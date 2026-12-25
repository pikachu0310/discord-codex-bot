# 内部のしくみと開発

![しくみ：スレッドごとに、Codex の会話と作業コピーが 1 つずつ付く](images/architecture.ja.svg)

| 場所             | 役割                                                |
| ---------------- | --------------------------------------------------- |
| `src/main.ts`    | Discord のイベント、コマンド、起動時の検査          |
| `src/admin/`     | スレッドと担当（Worker）の対応、復旧、終了          |
| `src/worker/`    | Codex App Server との通信、途中経過と最終回答の整理 |
| `src/workspace/` | `WORK_BASE_DIR` への保存、作業コピーの作成          |

## 作業ディレクトリ

`WORK_BASE_DIR` 配下には次のデータが作られます。

```text
WORK_BASE_DIR/
├── repositories/   # clone した GitHub リポジトリ
├── worktrees/      # スレッドごとの作業コピー
├── threads/        # Discord スレッド情報
├── workers/        # Worker 状態
├── admin/          # Admin 状態
├── sessions/       # ターンの結果と受信バイト数（JSONL）
├── attachments/    # Discord 添付ファイル
├── temp/           # Codex CLI に渡す一時ファイル
└── audit/          # 監査ログ
```

このディレクトリは Bot が直接読み書きします。`/close` で消えるのは `worktrees/`
の作業コピーだけです。ほかは残ります。

## Codex との通信

作業実行には `codex app-server` の標準入出力を使います。 初期化後、新規会話は
`thread/start`、継続会話は `thread/resume`、 作業開始は `turn/start`
で処理します。作業中の追加入力は `turn/steer` で渡します。 質問
(`item/tool/requestUserInput`) への回答は、対応するリクエストへ返します。
作業終了と追加投稿が重なった場合は、終了を待って次の作業として受け付けます。

Discordへ送るのは、Codexの進捗メッセージ・質問・最終回答です。
コマンドの標準出力・標準エラー、ツールの結果、推論や未知のイベントは返信しません。
最終回答は途中経過と重複させずに送信し、本文・ツール出力・標準エラーを除いたターンの結果、受信バイト数、取得できた失敗箇所と終了コードを
`WORK_BASE_DIR/sessions/` に保存します。 利用枠は `account/rateLimits/read`
から取得します。

画像添付は `localImage` 入力、`CODEX_APPEND_SYSTEM_PROMPT` は
`developerInstructions` として渡します。本文は構造化データで送るため、 `--help`
や `-x` などで始まる本文もそのまま渡せます。 従来どおり、承認ポリシーは
`never`、サンドボックスは `danger-full-access` です。 App Server
の上記メソッドに対応した Codex CLI が必要です。

モデルと推論の強さは `src/model-presets.ts`
にあり、スレッドごとに保存します。未設定のスレッドは GPT-6.2 Sol / Extra High
です。初回のスレッド名の生成にも、そのスレッドの設定を使います。

2026-12-12 に WSL で Codex CLI 0.177.3 の初期化と終了を確認しました。 同版の
`codex app-server generate-ts --experimental` で通信形式を確認し、
認証が必要な会話・利用枠は模擬サーバーと固定の応答例でテストしています。
利用枠のリセット時刻が取得できない場合は「不明」と表示します。

2026-12-25 に、未ログインの Codex CLI 0.177.3 と 0.180.0
で、起動から依頼の送信までの通信と、認証の失敗が Discord
に伝わることを確かめました。ログイン後の会話は、この日は確かめていません。

## 残ったヘッドレスブラウザの片付け

puppeteer は Chromium を別のプロセスグループで起動し、Node の終了時に閉じます。
Codex がコマンドを止めたときに Node だけが先に終わると、Chromium が init
に引き取られて残り、CPU を使い続けます。

Bot は起動時、各ターンの終了後、5 分ごとに、次の条件をすべて満たすブラウザを
止めます。Linux だけで動き、`ps` を使います。

- `--headless` の Chromium / Chrome（または headless shell）
- 起動した親がもういない（親が PID 1 や init）
- 作業ディレクトリが `WORK_BASE_DIR/worktrees/<スレッド>` の中で、そのスレッドの
  Codex が実行中でない
- 起動から 1 分以上たっている

プロセスグループへ SIGTERM を送り、5 秒後も残っていれば SIGKILL します。
同じスレッドの `chrome_crashpad_handler`
も片付けます。プロファイルの削除は下記の条件に限ります。実行中のスレッドのブラウザと、
作業コピーの外で起動したブラウザには触れません。

puppeteer は `browser.close()` を待たずにスクリプトが終わると、一時プロファイル
（数十〜数百 MB）を消しません。同じ掃除で、Bot の TMPDIR（Codex
が引き継ぐ。`nix develop` ではシェルごとに専用）にある
`puppeteer_dev_chrome_profile-*` のうち、どのプロセスも参照しておらず 1
時間以上更新のないものも消します。TMPDIR が未設定か `/tmp`
のときは、ほかのプログラムのものと区別できないので消しません。

## 開発

```bash
deno task dev    # 変更を監視して起動
deno task fmt
deno task lint
deno task check
deno task test
```

commit の前に同じ検査を自動で行うには、次を実行します。

```bash
deno task setup-hooks
```

README のデモの作り直し方は [scripts/demo](../scripts/demo/README.md)
にあります。

## 過去のメモ

次の文書は作った時点の記録で、今の実装とは違う所があります。

- [CODEX.md](CODEX.md): 以前の構成
- [go-rearchitecture-spec.md](go-rearchitecture-spec.md)、[rearchitecture-spec-v2.md](rearchitecture-spec-v2.md):
  作り直しの仕様
- [discord.md](discord.md)、[autocomplete.md](autocomplete.md)、[neverthrow.md](neverthrow.md):
  ライブラリの調査
