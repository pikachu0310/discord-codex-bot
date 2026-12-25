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

### 6. スレッドの持ち主を区別しない（許可済みなら誰でも他人の作業を操作できる）

- 場所: `src/main.ts:529-547`（`/stop`）、`src/main.ts:549-557`（`/plan`）、`src/main.ts:866-880`（スレッド内のメッセージ）
- 起きる条件: 許可された人が 2 人以上いる、または `DISCORD_ALLOWED_USER_IDS=*` のとき。権限確認は「許可リストにいるか」だけで、スレッドを始めた人かどうかは見ない。別の人のスレッドで `/stop` を打てば実行を中断でき、`/plan` で計画モードを切り替えられ、普通の文を書けばそのワーカーへの指示になる。
- 影響: 信頼できる少人数なら仕様として妥当。`*` の運用では、見られる全員が他人の作業を止めたり、他人の作業ツリーで指示を出したりできる。
- 直し方の案: スレッド情報に始めた人の ID を持たせ、`/stop`・`/plan`・メッセージの入口で照合する（共同作業を許すなら設定で切り替える）。

## 疑い（確かめきれていない）

### 3. 質問ボタンの押し手と、生の出力の保存（未読の部分）

- 場所: `src/main.ts` の `handleQuestionButton`（未読）、`src/utils/discord-question.ts:43-52`、`src/worker/session-logger.ts:9-31`
- ボタンの `customId` は `codex-answer:<質問ID>:<番号>` で、押した人の ID を含まない。質問された本人以外（許可済みの別の人）が答えを押せるかは `handleQuestionButton` を読んで確かめる必要がある。番号が選択肢の範囲内かの確認も同じ所で要確認。
- `saveRawJsonlOutput` は Codex の生の JSONL をそのままディスクへ保存する。Codex が動かしたコマンドの出力（`env` や設定ファイルの中身など）に鍵が含まれれば、そのまま記録に残る。保存先の権限と保存期間、返事へ出す側（`src/worker/codex-stream-processor.ts`）での伏せ字は未確認。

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
