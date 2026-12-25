# コードレビューの記録 (2026-12-25)

対象: `main` の 7f6bfc9。読むだけの調査で、コードは直していない。
時間の制約（日本時間 17:00 まで、開始 16:51）のため、読めたのは入口の権限確認と Codex の起動設定だけ。
`src/main.ts`、`src/worker/worker.ts`、`src/workspace/workspace.ts`、`src/utils/exec.ts`、`src/browser-reaper.ts` などは未読。

## 確かな物

### 1. Codex は承認なし・サンドボックスなしで動く（権限確認が唯一の壁）

- 場所: `src/worker/codex-executor.ts:301-302`（`approvalPolicy: "never"`, `sandbox: "danger-full-access"`）、`src/constants.ts:14`（`--dangerously-bypass-approvals-and-sandbox`）
- 起きる条件: 常に。許可された人が送った文は、Bot を動かしている OS ユーザーの権限でそのまま任意のコマンドになる。`web_search: "live"` も有効なので、Web から読んだ文や添付ファイルの中身に仕込まれた指示（プロンプトインジェクション）でも同じ事が起きる。
- 影響: Bot の環境変数（Discord のトークンなど）、ホストのファイル、ほかのリポジトリの作業ツリーを Codex が読める・書ける。
- 直し方の案: Bot を専用の OS ユーザーかコンテナで動かす。Codex の子プロセスへ渡す環境変数から Discord のトークンなどを除く。可能なら `workspace-write` を既定にし、全権限は明示的な設定にする。

### 2. `DISCORD_ALLOWED_USER_IDS=*` でチャンネルを見られる全員が 1. の権限を持つ

- 場所: `src/env.ts:65-86`、`src/utils/discord-access.ts:20`
- 起きる条件: 設定が `*` だけのとき。意図した仕様だが、1. と合わせるとサーバーの参加者全員がホストで任意のコマンドを動かせる。
- 直し方の案: `*` のときは起動時に強い警告を出す、またはサンドボックスありのときだけ `*` を許す。

## 疑い（確かめきれていない）

### 3. 権限確認 `canUseBot` がすべての入口で呼ばれているか未確認

- 場所: `src/utils/discord-access.ts:11-21`、呼び出し側は `src/main.ts`
- `canUseBot` 自体は DM・Webhook・システムメッセージ・Bot を拒んでおり、見た範囲では正しい。ただしボタン、オートコンプリート、スレッド内の続きのメッセージの各入口で必ず通るかは `src/main.ts` を読んで確かめる必要がある。

### 4. 添付ファイルの保存名

- 場所: `src/attachments.ts:31-41`（`sanitizeAttachmentFileName`）
- `/` と `\` を置き換え、先頭の `.` を落としているので、見た範囲ではパスの外へ出る道は無い。保存する側（未読）が保存先の重複、サイズ上限、取得先 URL のホストを確かめているかは未確認。
