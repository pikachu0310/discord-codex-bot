# コードレビューの記録 (2026-12-25)

対象: `main` の 7f6bfc9。読むだけの調査で、コードは直していない。
時間の制約（日本時間 17:00 まで、開始 16:51）のため、読めたのは入口の権限確認と Codex の起動設定だけ。
`src/main.ts`、`src/worker/worker.ts`、`src/workspace/workspace.ts`、`src/utils/exec.ts`、`src/browser-reaper.ts` などは未読。

## 確かな物

### 1. Codex は承認なし・サンドボックスなしで動く（権限確認が唯一の壁）

- 場所: `src/worker/codex-executor.ts:301-302`（`approvalPolicy: "never"`, `sandbox: "danger-full-access"`）、`src/constants.ts:14`（`--dangerously-bypass-approvals-and-sandbox`）
- 起きる条件: 常に。許可された人が送った文は、Bot を動かしている OS ユーザーの権限でそのまま任意のコマンドになる。`web_search: "live"` も有効なので、Web から読んだ文や添付ファイルの中身に仕込まれた指示（プロンプトインジェクション）でも同じ事が起きる。
- 影響: ホストのファイル、ほかのスレッドの作業ツリー、Bot の環境変数を Codex が読める・書ける。`DISCORD_TOKEN` は `src/main.ts:350` で環境変数から消してあるので子プロセスには渡らない（確認済み）。それ以外の環境変数（GitHub の認証など）は `src/utils/codex-process.ts:6-12` が `env` を指定しないためそのまま引き継がれる。
- 直し方の案: Bot を専用の OS ユーザーかコンテナで動かす。Codex の子プロセスへ渡す環境変数を必要な物だけに絞る（`clearEnv: true` と許可リスト）。可能なら `workspace-write` を既定にし、全権限は明示的な設定にする。

### 2. `DISCORD_ALLOWED_USER_IDS=*` でチャンネルを見られる全員が 1. の権限を持つ

- 場所: `src/env.ts:65-86`、`src/utils/discord-access.ts:20`
- 起きる条件: 設定が `*` だけのとき。意図した仕様だが、1. と合わせるとサーバーの参加者全員がホストで任意のコマンドを動かせる。
- 直し方の案: `*` のときは起動時に強い警告を出す、またはサンドボックスありのときだけ `*` を許す。

### 5. `git` の実行に時間切れが無い

- 場所: `src/utils/exec.ts:24-60`（`exec`）、`src/git-utils.ts:130-145`（`runGit`）、呼び出しは `src/git-utils.ts:71-76`（`git clone`）など
- 起きる条件: 大きいリポジトリの clone、ネットワークが黙って切れたとき、認証の入力待ちになったとき。`process.output()` を待つだけで、打ち切る仕組みも中断の合図も無い。
- 影響: その `/start` は返事を返さないまま止まり、`git` の子プロセスが残る。同じリソースの直列キュー（`src/utils/serial.ts`）に並んだ後続も進まない可能性がある（キューとの関係は疑い）。
- 直し方の案: `exec` に `timeoutMs` と `AbortSignal` を足し、時間切れで `SIGKILL` する（`src/utils/codex-process.ts:30-66` の `runCodex` と同じ形）。`git` には環境変数 `GIT_TERMINAL_PROMPT=0` を渡して入力待ちを起こさない。

## 疑い（確かめきれていない）

### 3. 権限確認 `canUseBot` の後ろの道は未読

- 場所: `src/utils/discord-access.ts:11-21`、`src/main.ts:474`（InteractionCreate）、`src/main.ts:868`（MessageCreate）
- 入口は 2 つだけで、どちらも最初に `canUseBot` を通る（確認済み）。`canUseBot` は DM・Webhook・システムメッセージ・Bot を拒む。
- 未確認: 許可された人どうしの区別が無いように見える。A さんが始めたスレッドに B さん（同じく許可済み）が書き込んだり、A さん宛ての質問ボタンを B さんが押したりできるかは `src/main.ts:470-865` を読んで確かめる必要がある。

### 4. 添付ファイルの保存名

- 場所: `src/attachments.ts:31-41`（`sanitizeAttachmentFileName`）
- `/` と `\` を置き換え、先頭の `.` を落としているので、見た範囲ではパスの外へ出る道は無い。保存する側 `src/workspace/workspace.ts:198-275` は取得先を Discord の CDN の 2 つの origin に限り、リダイレクトを拒み、60 秒で打ち切り、スレッド ID とメッセージ ID を `safeId` に通している（確認済み、問題なし）。
- 疑い: 見た範囲（同 215-262 行）ではサイズの上限を確かめていない。`AbortSignal.timeout(60000)` があるので無限ではないが、60 秒で届く分はディスクに書かれる。Discord 側の上限に頼る形。`attachment.size` で先に弾く案がある。

## 問題なしと確かめた所

- `src/git-utils.ts:25-43` `parseRepository`: `<org>/<repo>` を英数字と `_ . -` に限り、`.` と `..` を拒む。clone は `--` の後ろに URL を置き、シェルを通さず配列で渡す（`src/git-utils.ts:71-76`）。届いた文がオプションやシェルのコマンドになる道は見た範囲では無い。
- `src/utils/codex-process.ts`: Linux では `setsid` でプロセスグループを作り、時間切れでグループごと `SIGKILL` する。`runCodex` の子プロセスは残らない作り。

## 読めなかった所（次に見るべき順）

1. `src/main.ts:470-865`（スラッシュコマンドとボタンの処理）
2. `src/worker/worker.ts`、`src/worker/codex-executor.ts`（中断、同時に届いたメッセージの扱い、app-server の子プロセスの後始末）
3. `src/admin/*`（スレッドとワーカーの対応、再起動後の復元）
4. `src/worker/session-logger.ts`、`src/worker/codex-stream-processor.ts`（記録や返事に鍵が出ないか）
5. `src/browser-reaper.ts`（`ps` の結果で止める相手を取り違えないか）
