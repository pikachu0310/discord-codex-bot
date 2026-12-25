// Scripted stand-in for the Codex CLI, used only by record.ts. No AI and no
// network: it plays one fixed conversation through the app-server protocol.
import { TextLineStream } from "std/streams/text_line_stream.ts";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const send = (packet: unknown) => console.log(JSON.stringify(packet));

if (Deno.args[0] === "--version") {
  console.log("codex-cli (demo stand-in)");
  Deno.exit(0);
}
if (Deno.args[0] === "login") Deno.exit(0);
if (Deno.args[0] === "exec") {
  // Names the Discord thread and the branch after the first reply.
  send({
    type: "item.completed",
    item: {
      type: "agent_message",
      text: JSON.stringify({
        threadName: "再設定リンクの修正",
        branchPrefix: "fix",
        branchSlug: "password-reset-link",
      }),
    },
  });
  Deno.exit(0);
}

const at = { threadId: "demo-thread", turnId: "demo-turn" };
const say = (text: string, phase: string) =>
  send({
    method: "item/completed",
    params: { ...at, item: { type: "agentMessage", phase, text } },
  });

// The bot starts one process for the rate limits before and after a turn.
const usageFile = Deno.env.get("DEMO_USAGE_FILE")!;
const used = () => Number(Deno.readTextFileSync(usageFile));

const lines = Deno.stdin.readable.pipeThrough(new TextDecoderStream())
  .pipeThrough(new TextLineStream());
for await (const line of lines) {
  const packet = JSON.parse(line);
  if (packet.method === "initialize") {
    send({ id: packet.id, result: {} });
  } else if (packet.method === "account/rateLimits/read") {
    const limit = (windowDurationMins: number, usedPercent: number) => ({
      windowDurationMins,
      usedPercent,
      resetsAt: windowDurationMins === 300 ? 1798189200 : 1798506000,
    });
    send({
      id: packet.id,
      result: {
        rateLimits: {
          primary: limit(300, 18 + used()),
          secondary: limit(10080, 40 + Math.floor(used() / 2)),
        },
      },
    });
  } else if (packet.method === "thread/start") {
    send({ id: packet.id, result: { thread: { id: at.threadId } } });
  } else if (packet.method === "turn/start") {
    send({ id: packet.id, result: { turn: { id: at.turnId } } });
    await pause(300);
    say(
      "原因を見つけました。リンク先が古い URL のままです。直してテストを足します。",
      "commentary",
    );
    await pause(300);
    send({
      id: "question",
      method: "item/tool/requestUserInput",
      params: {
        ...at,
        questions: [{
          id: "old-url",
          header: "古い URL",
          question: "前のリンクはどうしますか？",
          options: [
            { label: "転送する", description: "新しいページへ送る" },
            { label: "消す", description: "404 にする" },
          ],
        }],
      },
    });
  } else if (packet.id === "question") {
    Deno.writeTextFileSync(usageFile, "2");
    await pause(300);
    say(
      "直しました。\n- 「パスワードを忘れた」のリンク先を修正\n- 古い URL から新しいページへ転送\n- テストを 2 件追加（すべて成功）",
      "final_answer",
    );
    send({
      method: "turn/completed",
      params: { ...at, turn: { id: at.turnId, status: "completed" } },
    });
  }
}
