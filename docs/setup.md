# 設定と運用

最短の手順は [README](../README.md#10-分で動かす) にあります。

## 環境変数

`.env` に書きます。

| 変数                               | 必須 | 説明                                                                                                                                                           |
| ---------------------------------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DISCORD_TOKEN`                    | 必須 | Discord Bot のトークン。                                                                                                                                       |
| `DISCORD_ALLOWED_USER_IDS`         | 必須 | 使ってよい人の Discord ユーザー ID。カンマ区切り。`*` だけを書くと、Bot のいるチャンネルを見られる全員が使えます（Discord 側の権限で見える人を絞る運用向け）。 |
| `WORK_BASE_DIR`                    | 必須 | リポジトリ、作業コピー、状態、ログの保存先。無ければ作ります。先頭の `~/` はホームディレクトリに置き換えます。                                                 |
| `CODEX_APPEND_SYSTEM_PROMPT`       | 任意 | Codex に毎回渡す追加の指示。Bot 全体で共通です。                                                                                                               |
| `CODEX_STATUS_TIME_ZONE`           | 任意 | 利用枠のリセット時刻を表示するタイムゾーン。例: `Asia/Tokyo`。未設定なら UTC です。                                                                            |
| `CODEX_THREAD_NAMING_INSTRUCTIONS` | 任意 | スレッド名と、ブランチ名の `/` 以降の付け方。未設定なら、スレッド名は日本語、ブランチ名は英語です。                                                            |

複数の Bot で同じ `WORK_BASE_DIR` を共有しないでください。

## 必要なコマンド

起動時に、`deno` 以外を検査します。

| コマンド | 用途                                                                                        |
| -------- | ------------------------------------------------------------------------------------------- |
| `deno`   | Bot 本体の実行。2 系を使います。                                                            |
| `git`    | リポジトリの取得と更新、作業ブランチの作成。                                                |
| `codex`  | 依頼の実行。Codex App Server の[この通信](internals.md#codex-との通信)に対応した版が必要。  |
| `rsync`  | スレッドごとの作業コピーの作成。                                                            |
| `setsid` | Linux だけで必要。Codex を専用のプロセスグループで起動します（`util-linux` に含まれます）。 |

## Discord 側の権限

起動時に表示する招待用の URL は、次の権限を求めます。自分で URL
を作るときも同じものを選び、scope は `bot` と `applications.commands`
にしてください。

- View Channels
- Send Messages
- Send Messages in Threads
- Create Public Threads
- Read Message History
- Add Reactions
- Manage Threads（`/close` でスレッドを閉じるため）

Intent は Message Content Intent だけが必要です。Server Members Intent
は使いません。

同じ Discord
アプリ（同じトークン）をほかのプロセスと共有できます。スラッシュコマンドは一括で上書きせず、自分のコマンド（`start`・`stop`・`plan`・`model`・`status`・`active-threads`・`close`）だけを作る・更新します。ほかのコマンドやボタンの操作には反応しません。

## 安全に使うために

- 許可した人は、Bot を動かす OS
  ユーザーと同じ権限でコマンドを実行できます。Codex の承認ポリシーは
  `never`、サンドボックスは `danger-full-access` です。
- 専用の隔離した環境を用意し、信頼できる利用者とリポジトリに限ってください。
- Bot、Webhook、DM からの操作は常に拒否します。
- 応答は、そのスレッドを見られる人全員に見えます。
- Bot のトークンは Codex
  などの子プロセスに渡しません。ただし、同じユーザーが読めるファイル（`.env`
  や認証ファイルを含む）や、ほかの環境変数は隔離しません。

## 非公開リポジトリを使う

Bot は `https://github.com/owner/repo.git` を `git clone` します。Bot
を動かすユーザーで、git の認証を先に設定してください。GitHub CLI を使う例です。

```bash
gh auth login
gh auth setup-git
```

同じユーザーで次が通れば、`/start` でも使えます。

```bash
git ls-remote https://github.com/owner/repo.git
```

## 常に動かす（Linux の例）

systemd のユーザーサービスにすると、ログアウト後や再起動後も動きます。
`~/.config/systemd/user/discord-codex-bot.service` を作ります。

```ini
[Unit]
Description=Discord Codex Bot
# 設定の誤りで起動に失敗し続けたら、5 回で止める
StartLimitIntervalSec=600
StartLimitBurst=5

[Service]
WorkingDirectory=%h/discord-codex-bot
Environment=PATH=%h/.deno/bin:%h/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=%h/.deno/bin/deno task start
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
```

`codex` が別の場所にあるときは、`command -v codex` で調べたディレクトリを（nvm
などを使っているなら `node` の場所も）`PATH` に足してください。

```bash
systemctl --user daemon-reload
systemctl --user enable --now discord-codex-bot
loginctl enable-linger "$USER"
```

ログは次で見られます。

```bash
journalctl --user -u discord-codex-bot -f
```

## 更新する

```bash
git pull
```

そのあと Bot
を再起動します。作業スレッドは起動時に復旧します。実行中の作業は止まるので、終わってから再起動してください（スレッドで
`/status` を実行すると分かります）。

## つまずきやすい所

### 起動しない

原因と直し方をターミナルに表示します。

| 表示                                         | すること                                                                                            |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `DISCORD_TOKEN が設定されていません`         | `.env.example` を `.env` にコピーし、トークンを書く                                                 |
| `DISCORD_ALLOWED_USER_IDS に…`               | 名前ではなく、数字のユーザー ID を書く                                                              |
| `次のものを入れて、もう一度起動…`            | 表示されたコマンドを入れ、Bot を動かすユーザーの `PATH` から実行できるようにする                    |
| `DISCORD_TOKEN が正しくありません`           | Developer Portal の Bot ページで Reset Token し、`.env` を書き直す                                  |
| `Message Content Intent が無効です`          | Developer Portal の Bot ページでオンにして保存する                                                  |
| `WORK_BASE_DIR を使えません`                 | Bot を動かすユーザーが書き込める場所にする                                                          |
| `Codex CLI のログインを確認できませんでした` | 起動は続く。Bot を動かすユーザーで `codex login` を実行する。別の認証方法を設定済みなら無視してよい |

### `/start` が Discord に出ない

Bot が起動しているか、起動時に表示する URL で招待したかを確かめ、Discord
を再読み込みしてください。

### スレッドに書いても反応しない

- `/start` で作ったスレッドだけに反応します。
- 書いた人のユーザー ID が `DISCORD_ALLOWED_USER_IDS` に必要です。
- `!` で始まるメッセージは無視します。

### `リポジトリ準備に失敗しました`

`CLONE_FAILED`
は、名前の間違いか、[非公開リポジトリの認証](#非公開リポジトリを使う)が原因のことが多いです。
`UPDATE_FAILED`
は、取得済みのリポジトリの更新に失敗しています。`WORK_BASE_DIR/repositories/`
の中で `git fetch` を試してください。

### `CODEX_EXECUTION_FAILED`

Bot を動かすユーザーで次を確かめてください。systemd
などで別のユーザーとして動かすなら、そのユーザーでのログインが必要です。

```bash
codex login status
```

ログイン済みなら、`/model`
で別のモデルを選んで試してください。使えるモデルはアカウントによって異なります。
