# Discord Codex Bot

Discord のスレッドから Codex CLI を動かすための Bot です。

`/start owner/repo` で GitHub
リポジトリごとの作業スレッドを作成し、そのスレッドに投稿されたメッセージを Codex
CLI へ渡します。Codex の進捗メッセージと最終応答は Discord
に返され、同じスレッド内では Codex セッションを継続できます。

## できること

- Discord のスラッシュコマンドから作業スレッドを作成
- `owner/repo` 形式の GitHub リポジトリを clone / update
- スレッドごとに独立した作業ディレクトリと Codex セッションを管理
- 通常メッセージと画像添付を Codex CLI に転送
- Codex の JSON ストリームを Discord 向けに整形して返信
- 実行中 Codex の中断、プランモード、スレッドのクローズ
- Bot 再起動後のアクティブスレッド復旧

## Codex BOT 使い方

Bot を使う人向けの基本操作だよ。

- `/start repository:<GitHubの名前/レポジトリ名>`:
  作業用スレッドを作るよ。レポジトリをクローンしてそのスレッド専用の作業用フォルダを作り
  Codex がその中で依頼を実行するよ。
  - 例: `/start repository:pikachu0310/discord-codex-bot`
  - スレッドにメッセージを投稿: その内容が Codex
    への依頼になるよ。修正や実装、調査や説明依頼などをそのまま書けるよ。
  - Codex から質問があるときは `codexから質問があります❗ @依頼の送信者`、
    作業が完了したときは `codexの作業が完了しました❗ @依頼の送信者`
    で通知するよ。メンション先の設定は不要で、通常の進捗は通知を抑えるよ。
  - スレッドに画像やファイルを添付: 添付ファイルも Codex
    に渡せるよ。送信できない巨大な指示をテキストファイルで送ったり、スクショやファイルなどを渡したい時に使えるよ。
  - スレッド内では `!` から始まるメッセージに Bot
    は反応しないよ。ユーザー同士で会話したい時に使えるよ。
- `/stop`: そのスレッドで実行中の Codex
  を止めるよ。間違えたときや処理を中断したい時に使うよ。
- `/plan`:
  そのスレッドをプランモードにするよ。いきなり実装せず、まず方針や作業計画を出してほしい時に使うよ。
- `/active-threads`:
  まだ生きている作業スレッドを確認するよ。各アクティブスレッドから、コマンドを実行した人宛てに
  silent mention が送られるよ。
- `/close`:
  その作業スレッドを終了するよ。作業コピーを片付けて容量を空け、Discord
  のスレッドもクローズするよ。Discord 側でアーカイブするだけでは、
  自動アーカイブも含めて作業の中断や作業コピーの削除はしません。
  アーカイブ後に片付ける場合はスレッドを再開して `/close` を実行してください。

## 必須コマンド

Bot を起動・運用するホストには次のコマンドが必要です。

| コマンド | 必須         | 用途                                                                                                         |
| -------- | ------------ | ------------------------------------------------------------------------------------------------------------ |
| `deno`   | 必須         | Bot 本体の起動、型チェック、テスト実行に使います。Deno 2 系を想定しています。                                |
| `git`    | 必須         | 対象リポジトリの clone / fetch / checkout / 作業ブランチ作成に使います。                                     |
| `codex`  | 必須         | Discord から受け取った依頼を実行する Codex CLI です。                                                        |
| `rsync`  | 必須         | スレッドごとの作業コピーを作成します。                                                                       |
| `setsid` | Linux で必須 | Codex を専用のプロセスグループで起動します。                                                                 |
| `gh`     | 任意         | Bot 本体の起動には不要です。リポジトリ管理やこのプロジェクトの PR 作成など、開発・運用補助で使うと便利です。 |

起動時に `git`、`codex`、作業コピー用の `rsync`、Linux では
`setsid`（util-linux）を検査します。`deno` は `deno task start`
自体の実行に必要です。

インストール例:

```bash
# Deno
curl -fsSL https://deno.land/install.sh | sh

# Codex CLI
npm install -g @openai/codex@0.177.3
codex login

# GitHub CLI（任意）
brew install gh
gh auth login
```

`git` は OS のパッケージマネージャ、または https://git-scm.com/downloads
から導入してください。

## Discord 側の準備

同じ Discord
アプリ（同じトークン）をほかのプロセスと共有できます。スラッシュコマンドは一括で上書きせず、自分のコマンド（`start`・`stop`・`plan`・`model`・`status`・`active-threads`・`close`）だけを作る・更新します。ほかのコマンドやボタンの操作には反応しません。

1. Discord Developer Portal で Application を作成します。
2. Bot を作成し、Bot Token を取得します。
3. Bot に必要な Intent を有効化します。
   - Server Members Intent は不要です。
   - Message Content Intent はスレッド内メッセージを読むために必要です。
4. OAuth2 URL Generator で `bot` と `applications.commands` scope を選び、Bot
   をサーバーへ招待します。
5. Bot 権限として、少なくとも次を付与します。
   - View Channels
   - Send Messages
   - Send Messages in Threads
   - Create Public Threads
   - Read Message History
   - Add Reactions
   - Manage Threads（Botが `/close` でスレッドを閉じるために必要）

## セットアップ

```bash
git clone <this-repository-url>
cd discord-codex-bot

cp .env.example .env
$EDITOR .env

deno task start
```

`.env` には最低限 `DISCORD_TOKEN`、`DISCORD_ALLOWED_USER_IDS`、`WORK_BASE_DIR`
を設定します。

```dotenv
DISCORD_TOKEN=your_discord_bot_token_here
DISCORD_ALLOWED_USER_IDS=123456789012345678
WORK_BASE_DIR=/absolute/path/to/codex-bot-work
CODEX_STATUS_TIME_ZONE=Asia/Tokyo
CODEX_THREAD_NAMING_INSTRUCTIONS="threadNameは日本語、branchSlugは英語で作成してください"
```

`WORK_BASE_DIR` は絶対パスを推奨します。`.env` 内の `~`
はシェルのようには展開されないため、`/home/your-user/codex-bot-work`
のように書いてください。

## 環境変数

| 変数                               | 必須 | 説明                                                                                                                                                                                                          |
| ---------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DISCORD_TOKEN`                    | 必須 | Discord Bot Token。                                                                                                                                                                                           |
| `DISCORD_ALLOWED_USER_IDS`         | 必須 | 実行を許可する Discord ユーザー ID をカンマ区切りで指定します。`*` だけを書くと、Bot のいるチャンネルを見られる全員が使えます（Discord 側の権限で見える人を絞る運用向け）。未設定・不正な場合は起動しません。 |
| `WORK_BASE_DIR`                    | 必須 | Bot がリポジトリ、作業コピー、スレッド状態、ログを保存するディレクトリ。                                                                                                                                      |
| `CODEX_APPEND_SYSTEM_PROMPT`       | 任意 | Codex CLI に渡す追加システムプロンプト。Bot 全体で共通適用されます。                                                                                                                                          |
| `CODEX_STATUS_TIME_ZONE`           | 任意 | Codex limit reset 時刻の表示タイムゾーン。例: `Asia/Tokyo`。                                                                                                                                                  |
| `CODEX_THREAD_NAMING_INSTRUCTIONS` | 任意 | スレッド名と `/` 以降のブランチ名について、言語や表現を指定する追加指示。                                                                                                                                     |

## 詳しい使い方

### 1. 作業スレッドを作る

Discord の通常チャンネルで次を実行します。

```text
/start repository:owner/repo
```

Bot は対象リポジトリを `WORK_BASE_DIR/repositories/` に clone
します。すでに存在する場合は fetch
してデフォルトブランチへ更新します。その後、Discord
スレッドを作成し、スレッド専用の作業コピーを `WORK_BASE_DIR/worktrees/`
に用意します。

### 2. スレッドへ依頼を書く

作成されたスレッドに通常の Discord メッセージを投稿します。Bot はその内容を
Codex App Server に渡し、進捗と応答を同じスレッドへ返します。
初回応答の送信後、会話内容を要約して Discord スレッド名と作業ブランチ名を
自動更新します。

画像添付がある場合、Bot は添付ファイルを `WORK_BASE_DIR/attachments/`
に保存し、対応する画像パスを Codex の画像入力として渡します。

### 3. 継続して会話する

作業中の追加投稿は、実行中の Codex にそのまま渡されます。同じセッションの Codex
プロセスを重複起動しません。完了後の投稿は、前回のセッションを再開して実行します。
スレッドごとにセッションと作業コピーが分かれるため、別スレッドの作業と混ざりません。

Codex が質問した場合は、同じスレッドに通常のメッセージで回答してください。
選択肢付きの質問には、表示されたDiscordのボタンで回答できます。 番号（例:
`2`）や自由文での回答も使えます。回答済み・取り消し済みのボタンは
無効になり、同じボタンを連続して押しても回答を重複送信しません。
Bot再起動前の古いボタンは使用できませんが、同じスレッドに自由文で返信して会話を続けられます。
通常の質問も作業中の非同期の質問も、生成された時点で表示します。 質問待ち中も
`/stop` で中断できます。質問が出た後に作業がいったん完了しても、
同じスレッドの回答から会話を続けられます。

依頼につくリアクションは、👀 受付、⚙️ 作業中、❓ 回答待ち、✅ 完了、 ❌
エラーを表します。途中の状態は完了後に残しません。 `/status`
では、このスレッドの作業状態とモード、利用枠を確認できます。

`!` から始まるメッセージは Bot
が無視するため、同じスレッド内でユーザー同士の会話に使えます。

## スラッシュコマンド

すべてのコマンド・ボタン・依頼は、サーバー内で `DISCORD_ALLOWED_USER_IDS`
に指定した利用者だけが操作できます（`*`
のときは、チャンネルを見られる全員）。Bot・Webhook・DM
からの操作は常に拒否します。

| コマンド                       | 実行場所       | 説明                                                                       |
| ------------------------------ | -------------- | -------------------------------------------------------------------------- |
| `/start repository:owner/repo` | 通常チャンネル | リポジトリを準備し、新しい作業スレッドを作ります。                         |
| `/stop`                        | 作業スレッド   | 実行中の Codex プロセスを中断します。                                      |
| `/plan`                        | 作業スレッド   | プランモードを切り替えます。もう一度実行すると通常モードに戻ります。       |
| `/model [preset]`              | 作業スレッド   | モデルと推論の強さを確認・変更します。                                     |
| `/status`                      | どこでも       | Codex の 5h / Weekly limit を確認します。                                  |
| `/active-threads`              | どこでも       | 現在アクティブな作業スレッドから、実行者宛てに silent mention を送ります。 |
| `/close`                       | 作業スレッド   | Worker を終了し、Discord スレッドをクローズします。                        |

`/start` の repository 入力は、すでに Bot
が取得済みのローカルリポジトリを候補としてオートコンプリートします。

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

このディレクトリは Bot が直接読み書きします。複数環境で同じ `WORK_BASE_DIR`
を共有しないでください。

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

新規スレッドとモデル未設定の既存スレッドは GPT-6.2 Sol / Extra High
で始まります。 `/model` で次のターンのモデルを確認できます。`preset` で Sol
または Astra と、 Medium または Extra High
の組み合わせを選べます。設定はスレッドごとに保存され、 セッション再開・Bot
再起動後も有効です。作業中に変更すると次のターンから適用されます。
初回のスレッド名生成にも、そのスレッドの設定を使います。

2026-12-12 に WSL で Codex CLI 0.177.3 の初期化と終了を確認しました。 同版の
`codex app-server generate-ts --experimental` で通信形式を確認し、
認証が必要な会話・利用枠は模擬サーバーと固定の応答例でテストしています。
利用枠のリセット時刻が取得できない場合は「不明」と表示します。
モデルの利用可否は実行環境で確認してください。

許可した人はサーバー上で Bot の OS ユーザーと同じ権限でコマンドを実行できます。
専用の隔離環境を用意して、信頼できる利用者とリポジトリに限定してください。
応答はスレッドを閲覧できる人全員に見えます。Bot
のトークンは子プロセスの環境変数から外しますが、
同じユーザーが読める認証ファイルや他の環境変数は隔離されません。

### 残ったヘッドレスブラウザの片付け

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

よく使うコマンド:

```bash
deno task fmt
deno task lint
deno task check
deno task test
```

開発中にファイル変更を監視して起動する場合:

```bash
deno task dev
```

pre-commit hook を設定する場合:

```bash
deno task setup-hooks
```

## トラブルシュート

### `DISCORD_TOKEN is not set`

`.env` が存在するか、`DISCORD_TOKEN` が設定されているか確認してください。

### `WORK_BASE_DIR is not set`

`.env` に
`DISCORD_ALLOWED_USER_IDS=123456789012345678
WORK_BASE_DIR=/absolute/path/to/workdir`
を設定してください。相対パスや `~` より絶対パスを推奨します。

### `git` または `codex` が見つからない

Bot 起動時のシステムチェックに失敗しています。Bot を起動するユーザーの `PATH`
から `git --version` と `codex --version` が実行できるようにしてください。

### Codex が認証エラーになる

Bot を起動するユーザーで `codex login` を完了してください。systemd
などで別ユーザーとして起動する場合、その実行ユーザー側で認証が必要です。

### private repository を使いたい

現行実装は `git clone https://github.com/owner/repo.git` を使います。private
repository を扱う場合は、Bot 実行ユーザーの Git
認証情報を事前に設定してください。

## 関連ドキュメント

- `docs/discord.md`: Discord.js 連携メモ
- `docs/autocomplete.md`: `/start` オートコンプリート調査メモ
- `docs/CODEX.md`: 過去のアーキテクチャメモ
- `docs/rearchitecture-spec-v2.md`: 再設計仕様メモ
