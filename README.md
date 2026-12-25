# Discord Codex Bot

[English](README.en.md)

**Discord のスレッドから、自分のマシンの Codex に開発を頼める Bot です。**
スマホからでも、修正や調査を頼み、質問に答え、結果を受け取れます。

![/start でスレッドを作り、修正を頼み、質問にボタンで答え、完了の通知を受け取るまでの再現](docs/images/demo.ja.gif)

<sub>再現です。文面は Bot が実際に送るもの、AI
の返事は用意した例です（[作り方](scripts/demo/README.md)）。</sub>

## 便利なところ

- **離れていても進む**:
  途中経過、質問、完了が同じスレッドに届きます。質問と完了はメンションで知らせます。
- **同時に頼める**: スレッドごとに作業コピーと Codex の会話が分かれます。
- **途中で口を出せる**: 作業中の追記、`/stop` での中断、`/plan`
  での計画だけの依頼ができます。画像やファイルも渡せます。
- **続きから頼める**: Bot を再起動しても、同じスレッドで会話を続けられます。

![しくみ：スレッドごとに、Codex の会話と作業コピーが 1 つずつ付く](docs/images/architecture.ja.svg)

## 10 分で動かす

> [!WARNING]
> 許可した人は、Bot を動かすマシンで **Bot
> と同じ権限のコマンドを実行できます**（Codex
> を承認なし・サンドボックスなしで動かします）。
> 専用のマシンやユーザーで動かし、信頼できる人とリポジトリだけに使ってください。

必要なもの: Linux か macOS、Codex を使えるアカウント、管理できる Discord
サーバー。Windows では WSL を使ってください。

### 1. 必要なコマンドを入れる

`git`、`rsync`、[Deno 2](https://docs.deno.com/runtime/getting_started/installation/)、[Codex CLI](https://github.com/openai/codex)
を使います。Ubuntu / Debian の例です（Codex CLI の導入に
[Node.js](https://nodejs.org/) が必要です）。

```bash
sudo apt install -y git rsync curl unzip
curl -fsSL https://deno.land/install.sh | sh -s -- -y
npm install -g @openai/codex@0.177.3
codex login
```

Deno を入れたあとは、ターミナルを開き直してください。画面のないサーバーでは
`codex login --device-auth` を使えます。npm が `EACCES`
で失敗したら、`sudo npm install -g …` で入れてください。

### 2. Discord の Bot を作る

1. [Discord Developer Portal](https://discord.com/developers/applications) で
   **New Application** を押します。
2. **Bot** ページの **Message Content Intent**
   をオンにして保存します（忘れると起動しません）。
3. 同じページの **Reset Token** でトークンを取り、控えます。

### 3. 設定する

```bash
git clone https://github.com/pikachu0310/discord-codex-bot.git
cd discord-codex-bot
cp .env.example .env
```

`.env` を開き、次の 2 つを書きます。残りはそのままで動きます。

| 変数                       | 書くもの                                                                                                                                                   |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DISCORD_TOKEN`            | 手順 2 のトークン                                                                                                                                          |
| `DISCORD_ALLOWED_USER_IDS` | 自分の Discord ユーザー ID。Discord の「設定 → 詳細設定 → 開発者モード」をオンにし、自分の名前を右クリックして「ユーザー ID をコピー」。複数はカンマ区切り |

### 4. 起動して招待する

```bash
deno task start
```

足りないコマンドや設定があれば、入れ方や直し方を表示します。Bot
がまだどのサーバーにもいなければ、**招待用の URL**
を表示するので、開いて招待してください。

### 5. 頼む

Discord のチャンネルで `/start` を実行し、できたスレッドに依頼を書きます。

```text
/start repository:owner/repo
```

うまくいかないときは
[つまずきやすい所](docs/setup.md#つまずきやすい所)を見てください。

## コマンド

| コマンド                       | 説明                                                                 |
| ------------------------------ | -------------------------------------------------------------------- |
| `/start repository:owner/repo` | リポジトリを取得し、作業スレッドを作る                               |
| `/stop`                        | 実行中の Codex を中断する                                            |
| `/plan`                        | 実装の前に計画を出すモードを切り替える                               |
| `/model [preset]`              | モデルと推論の強さを確認・変更する                                   |
| `/status`                      | 作業状態と Codex の利用枠を見る                                      |
| `/active-threads`              | 続いている作業スレッドのそれぞれで、自分に通知なしのメンションを送る |
| `/close`                       | スレッドを終え、**作業コピーを消す**（push していない変更も消える）  |

`!` で始まるメッセージには反応しません。人同士の会話に使えます。

## もっと詳しく

- [設定と運用](docs/setup.md):
  環境変数、非公開リポジトリ、常に動かす方法、困ったとき
- [使い方](docs/usage.md): 質問への答え方、添付、リアクションの意味
- [内部のしくみと開発](docs/internals.md): Codex
  との通信、保存するデータ、テスト
