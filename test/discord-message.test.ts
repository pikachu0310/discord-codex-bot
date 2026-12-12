import { assert, assertEquals } from "std/assert/mod.ts";
import { MessageFlags } from "discord.js";
import {
  buildDiscordMessages,
  splitIntoDiscordChunks,
} from "../src/utils/discord-message.ts";

Deno.test("buildDiscordMessages: 質問・完了時は送信者だけを通知する", () => {
  for (
    const [notification, header] of [
      ["question", "codexから質問があります❗"],
      ["complete", "codexの作業が完了しました❗"],
    ] as const
  ) {
    const messages = buildDiscordMessages(
      "回答してください。 @everyone <@999>",
      "123",
      notification,
    );
    assertEquals(messages, [{
      content: `${header} <@123>\n\n回答してください。 @everyone <@999>`,
      allowedMentions: { parse: [], users: ["123"], repliedUser: false },
    }]);
  }
});

Deno.test("buildDiscordMessages: 長い質問は先頭だけ通知し、全チャンクが文字数制限に収まる", () => {
  const messages = buildDiscordMessages("あ".repeat(5000), "123", "question");
  assert(messages.length > 1);
  for (const [index, message] of messages.entries()) {
    assert((message.content?.length ?? 0) <= 2000);
    assertEquals(message.allowedMentions?.users, index === 0 ? ["123"] : []);
    assertEquals(
      message.flags,
      index === 0 ? undefined : MessageFlags.SuppressNotifications,
    );
  }
});

Deno.test("buildDiscordMessages: 通常の進捗・追加入力の受領は通知しない", () => {
  assertEquals(buildDiscordMessages("作業中です <@123>", "123"), [{
    content: "作業中です <@123>",
    allowedMentions: { parse: [], users: [], repliedUser: false },
    flags: MessageFlags.SuppressNotifications,
  }]);
  assertEquals(buildDiscordMessages(" \n ", "123", "complete"), []);
});

Deno.test("splitIntoDiscordChunks: 空白だけの入力は送信チャンクにしない", () => {
  assertEquals(splitIntoDiscordChunks(" \n\t "), []);
});

Deno.test("splitIntoDiscordChunks: コードブロック間の空白だけの区間を除外する", () => {
  const chunks = splitIntoDiscordChunks(
    "```ts\nconst a = 1;\n```\n\n```ts\nconst b = 2;\n```",
    24,
  );

  assertEquals(chunks, [
    "```ts\nconst a = 1;\n```",
    "```ts\nconst b = 2;\n```",
  ]);
});

Deno.test("長いコード見出しや閉じ忘れでも文字数制限を守り絵文字を分断しない", () => {
  const text = "a" + "🌟".repeat(2400);
  for (const msg of ["```" + text + "\nabc```", "```ts\n" + text, text]) {
    const chunks = splitIntoDiscordChunks(msg);
    assertEquals(chunks.join(""), msg);
    for (const chunk of chunks) {
      assert(chunk.length <= 1500 && !/[\uD800-\uDBFF]$/.test(chunk));
    }
  }
});
