import { assert, assertEquals } from "std/assert/mod.ts";
import {
  formatCodexStatus,
  parseCodexRateLimits,
} from "../src/codex-status.ts";
import { editStatusReply } from "../src/status-reply.ts";

const state = "次のターンのモデル: GPT-6.2 Sol / Extra High\nモード: 通常";
function limits(count: number) {
  return parseCodexRateLimits({
    rateLimitsByLimitId: Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`枠${i}`, {
        primary: { windowDurationMins: 300, usedPercent: i, resetsAt: null },
        secondary: { windowDurationMins: 10080 },
      }]),
    ),
  })._unsafeUnwrap();
}

async function reply(
  question: string,
  status: ReturnType<typeof limits> | string,
) {
  const replies: string[] = [];
  await editStatusReply(
    {
      async editReply({ content, allowedMentions }) {
        assert(content && content.length <= 2000, `長さ: ${content?.length}`);
        assertEquals(allowedMentions, { parse: [], repliedUser: false });
        replies.push(content);
      },
    },
    question,
    state,
    status,
  );
  assertEquals(replies.length, 1);
  return replies[0];
}

Deno.test("/status: 2000文字までは質問と枠の書式を維持する", async () => {
  const status = limits(2);
  const tail = "\n" + state + "\n```kotlin\n" + formatCodexStatus(status) +
    "\n```";
  const head = "❓ 回答待ち: ";
  const q = "```text\n🌟\n```\n<@123>";
  for (const size of [1999, 2000]) {
    const question = q.padEnd(size - head.length - tail.length, "あ");
    assertEquals(await reply(question, status), head + question + tail);
  }
  const over = await reply(
    q.padEnd(2001 - head.length - tail.length, "あ"),
    status,
  );
  assert(over.includes("省略") && over.endsWith(tail));

  const prefix = "あ".repeat(
    2000 - head.length - tail.length - "<@&…（省略）".length,
  );
  assertEquals(
    await reply(prefix + "<@&123456789>", status),
    head + prefix + "…（省略）" + tail,
  );
});

Deno.test("/status: 質問を省略しても絵文字と利用枠のコードブロックを壊さない", async () => {
  const status = limits(3);
  const question = "```text\n@everyone <@123> <@&456>\n" + "👩‍💻".repeat(600) +
    "\n```";
  const text = await reply(question, status);
  assert(text.includes("省略") && text.includes("@everyone <@123> <@&456>"));
  assertEquals(text.match(/```/g)?.length, 2);
  assert(
    text.endsWith(
      state + "\n```kotlin\n" + formatCodexStatus(status) + "\n```",
    ),
  );
  assert(!/[👩💻\u200d\ud800-\udfff]/u.test(text.replaceAll("👩‍💻", "")));
  const error = "Codex status の取得に失敗しました。";
  const failed = await reply(question, error);
  assert(failed.includes("省略") && failed.endsWith(state + "\n" + error));
});

Deno.test("/status: 枠だけで超過したら完全な行と省略数を返す", async () => {
  const status = limits(60);
  const rows = formatCodexStatus(status).split("\n");
  const text = await reply("確認？", status);
  assert(text.startsWith("❓ 回答待ち: 確認？\n" + state));
  const shown = text.split("```kotlin\n")[1].split("\n");
  assertEquals(shown.pop(), "```");
  const note = shown.pop();
  assert(shown.length > 0 && shown.length < rows.length);
  assertEquals(shown, rows.slice(0, shown.length));
  assertEquals(note, `…（${rows.length - shown.length}行省略）`);
});
