# Discord Codex Bot

[日本語](README.md)

**Ask Codex, running on your own machine, to work on code from a Discord
thread.** Request a fix, answer its questions, and get the result, even from
your phone.

![Re-enactment: create a thread with /start, ask for a fix, answer a question with a button, get a ping when it is done](docs/images/demo.en.gif)

<sub>Re-enactment. The message formats are what the bot really sends; the AI
replies are scripted ([how it is made](scripts/demo/README.md)).</sub>

> [!NOTE]
> The bot's own messages in Discord are in Japanese. You can write requests in
> any language Codex understands. Setup errors are shown in Japanese and
> English.

## Why use it

- **Work continues while you are away.** Progress, questions and results arrive
  in the same thread. Questions and results mention you.
- **Run requests in parallel.** Each thread has its own working copy and Codex
  session.
- **Step in at any time.** Add details while it works, stop it with `/stop`, or
  ask for a plan first with `/plan`. Images and files work too.
- **Pick up where you left off.** Conversations continue after a bot restart.

![How it works: each thread gets its own Codex session and working copy](docs/images/architecture.en.svg)

## Run it in 10 minutes

> [!WARNING]
> Everyone you allow can **run commands with the bot's permissions** on the
> machine that runs it. Codex runs without approvals and without a sandbox. Use
> a dedicated machine or user, and only trusted people and repositories.

You need Linux or macOS, an account that can use Codex, and a Discord server you
manage. On Windows, use WSL.

### 1. Install the commands

The bot uses `git`, `rsync`,
[Deno 2](https://docs.deno.com/runtime/getting_started/installation/) and the
[Codex CLI](https://github.com/openai/codex). On Ubuntu or Debian (installing
the Codex CLI needs [Node.js](https://nodejs.org/)):

```bash
sudo apt install -y git rsync curl unzip
curl -fsSL https://deno.land/install.sh | sh -s -- -y
npm install -g @openai/codex@0.177.3
codex login
```

Open a new terminal after installing Deno. On a server without a browser, use
`codex login --device-auth`. If npm fails with `EACCES`, use
`sudo npm install -g …`.

### 2. Create the Discord bot

1. Click **New Application** in the
   [Discord Developer Portal](https://discord.com/developers/applications).
2. On the **Bot** page, turn on **Message Content Intent** and save. The bot
   does not start without it.
3. On the same page, click **Reset Token** and copy the token.

### 3. Configure

```bash
git clone https://github.com/pikachu0310/discord-codex-bot.git
cd discord-codex-bot
cp .env.example .env
```

Open `.env` and fill in these two. The rest works as is.

| Variable                   | Value                                                                                                                                                                |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DISCORD_TOKEN`            | The token from step 2                                                                                                                                                |
| `DISCORD_ALLOWED_USER_IDS` | Your Discord user ID. In Discord, turn on Settings → Advanced → Developer Mode, then right-click your name and choose Copy User ID. Separate several IDs with commas |

To get English thread names, also add:

```dotenv
CODEX_THREAD_NAMING_INSTRUCTIONS="Write threadName and branchSlug in English"
```

### 4. Start and invite

```bash
deno task start
```

If a command or setting is missing, the bot tells you how to fix it. If it is
not in any server yet, it prints an **invite URL**. Open it to add the bot.

### 5. Ask

Run `/start` in a Discord channel, then write your request in the new thread.

```text
/start repository:owner/repo
```

## Commands

| Command                        | What it does                                                           |
| ------------------------------ | ---------------------------------------------------------------------- |
| `/start repository:owner/repo` | Fetch the repository and create a thread                               |
| `/stop`                        | Stop the running request                                               |
| `/plan`                        | Toggle plan mode: a plan first, before any code                        |
| `/model [preset]`              | Show or change the model and reasoning effort                          |
| `/status`                      | Show the thread's state and your Codex usage limits                    |
| `/active-threads`              | Mention you silently in every active thread                            |
| `/close`                       | End the thread and **delete its working copy**, unpushed work included |

Messages starting with `!` are ignored, so people can talk to each other.

## If something goes wrong

| Problem                              | Fix                                                                                                        |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Slash commands do not appear         | Check that the bot is running and was invited with the URL it prints, then reload Discord                  |
| `CLONE_FAILED`                       | Check the repository name. For private repositories, set up git credentials for the user that runs the bot |
| `CODEX_EXECUTION_FAILED`             | Run `codex login status` as the user that runs the bot, or try another model with `/model`                 |
| The bot ignores messages in a thread | Only threads made with `/start` work, and only for the user IDs in `.env`                                  |

More detail, in Japanese: [setup and operation](docs/setup.md),
[usage](docs/usage.md), [internals and development](docs/internals.md).
