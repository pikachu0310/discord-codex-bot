// Runs the real bot (src/main.ts) against the local stand-ins for Discord and
// Codex, and writes what the bot sent to transcript.json for the demo GIF.
//   deno run -A scripts/demo/record.ts
import { fromFileUrl, join } from "std/path/mod.ts";
import { DemoServer, IDS, type Json, type Sent } from "./server.ts";

type Button = { custom_id: string; label: string };
const buttons = (s: Sent) =>
  ((s.body.components as { components: Button[] }[] | undefined) ?? [])
    .flatMap((row) => row.components);

/** What people in the channel see, in order. Texts are exactly as sent. */
function timeline(
  sent: readonly Sent[],
  asked: ReadonlyMap<number, Json>,
  startId: string,
): Json[] {
  const events: Json[] = [];
  let reaction = "";
  sent.forEach((s, index) => {
    const own = asked.get(index);
    if (own) events.push(own);
    if (s.kind === "thread") events.push({ thread: s.body.name });
    if (s.kind === "channel") events.push({ rename: s.body.name });
    // Other replies are visible only to the person who pressed the button.
    if (s.kind === "reply" && s.target === startId) {
      events.push({ reply: s.body.content });
    }
    if (s.kind === "message") {
      const labels = buttons(s).map((button) => button.label);
      events.push({
        bot: s.body.content,
        ...(labels.length ? { buttons: labels } : {}),
      });
    }
    if (s.kind === "react" && s.body.emoji !== reaction) {
      reaction = s.body.emoji as string;
      events.push({ reaction });
    }
  });
  return events;
}

const root = fromFileUrl(new URL("../../", import.meta.url));
const here = join(root, "scripts/demo");
const temp = await Deno.makeTempDir({ prefix: "codex-bot-demo-" });
const run = async (args: string[], cwd: string) => {
  const { success, stderr } = await new Deno.Command("git", {
    args: [
      "-c",
      "user.name=demo",
      "-c",
      "user.email=demo@example.com",
      ...args,
    ],
    cwd,
  }).output();
  if (!success) throw new Error(new TextDecoder().decode(stderr));
};

// A local repository takes the place of github.com/you/your-app.
const origin = join(temp, "github/you/your-app.git");
await Deno.mkdir(origin, { recursive: true });
await run(["init", "-q", "-b", "main"], origin);
await run(["commit", "-q", "--allow-empty", "-m", "init"], origin);

const bin = join(temp, "bin");
await Deno.mkdir(bin);
const config = join(root, "deno.json");
await Deno.writeTextFile(
  join(bin, "codex"),
  `#!/bin/sh\nexec '${Deno.execPath()}' run -A --quiet --config '${config}' '${
    join(here, "codex.ts")
  }' "$@"\n`,
  { mode: 0o755 },
);
const usageFile = join(temp, "usage");
await Deno.writeTextFile(usageFile, "0");

const { imports } = JSON.parse(await Deno.readTextFile(config));
const importMap = join(temp, "import_map.json");
await Deno.writeTextFile(
  importMap,
  JSON.stringify({
    imports: {
      ...imports,
      "discord.js": new URL("./discord-shim.ts", import.meta.url).href,
    },
  }),
);

const server = new DemoServer();
const bot = new Deno.Command(Deno.execPath(), {
  args: [
    "run",
    "-A",
    "--quiet",
    "--no-lock",
    "--import-map",
    importMap,
    join(root, "src/main.ts"),
  ],
  cwd: root,
  env: {
    PATH: `${bin}:${Deno.env.get("PATH")}`,
    DISCORD_TOKEN: "demo",
    DISCORD_ALLOWED_USER_IDS: IDS.user,
    WORK_BASE_DIR: join(temp, "work"),
    CODEX_STATUS_TIME_ZONE: "Asia/Tokyo",
    DEMO_DISCORD_API: server.api,
    DEMO_USAGE_FILE: usageFile,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.file://${temp}/github/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/",
  },
  stdout: "inherit",
  stderr: "inherit",
}).spawn();

try {
  await server.waitFor((s) => s.kind === "command" && s.body.name === "close");
  server.sent.length = 0;
  const asked = new Map<number, Json>();
  const user = (event: Json) => asked.set(server.sent.length, event);

  user({ command: "/start repository:you/your-app" });
  const startId = server.command(IDS.channel, "start", [
    { name: "repository", type: 3, value: "you/your-app" },
  ]);
  const thread = await server.waitFor((s) => s.kind === "thread");
  await server.waitFor((s) =>
    s.kind === "message" && s.target === thread.target
  );

  const request = "「パスワードを忘れた」のリンクが動かない。直して";
  user({ user: request });
  server.say(thread.target, request);
  const question = await server.waitFor((s) =>
    s.kind === "message" && buttons(s).length > 0
  );
  const button = buttons(question)[0];
  user({ click: button.label });
  server.click(thread.target, question.body.id as string, button.custom_id);
  await server.waitFor((s) =>
    s.kind === "channel" && typeof s.body.name === "string"
  );

  await Deno.writeTextFile(
    join(here, "transcript.json"),
    JSON.stringify(timeline(server.sent, asked, startId), null, 2) + "\n",
  );
  console.log("transcript.json written");
} finally {
  bot.kill("SIGTERM");
  await bot.status;
  await server.close();
  await Deno.remove(temp, { recursive: true });
}
