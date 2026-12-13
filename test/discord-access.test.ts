import { assertEquals } from "std/assert/mod.ts";
import { canUseBot, isOwnInteraction } from "../src/utils/discord-access.ts";

Deno.test("Discordの操作と通常投稿はサーバー内の許可した本人だけを通す", () => {
  const allowed = new Set(["123"]);
  const inGuild = () => true;
  const user = { id: "123", bot: false };
  const message = { inGuild, author: user, webhookId: null, system: false };
  for (const actor of [user, { ...user, id: "12" }, { ...user, bot: true }]) {
    const expected = actor === user;
    assertEquals(canUseBot(allowed, { inGuild, user: actor }), expected);
    assertEquals(canUseBot(allowed, { ...message, author: actor }), expected);
  }
  assertEquals(canUseBot(allowed, { inGuild: () => false, user }), false);
  assertEquals(canUseBot(allowed, { ...message, inGuild: () => false }), false);
  assertEquals(canUseBot(allowed, { ...message, webhookId: "456" }), false);
  assertEquals(canUseBot(allowed, { ...message, system: true }), false);
});

Deno.test("* だけを許可すると、サーバー内の人間は誰でも使えるが Bot と DM は通さない", () => {
  const everyone = new Set(["*"]);
  const inGuild = () => true;
  const user = { id: "999", bot: false };
  assertEquals(canUseBot(everyone, { inGuild, user }), true);
  assertEquals(
    canUseBot(everyone, { inGuild, user: { ...user, bot: true } }),
    false,
  );
  assertEquals(canUseBot(everyone, { inGuild: () => false, user }), false);
  assertEquals(
    canUseBot(everyone, {
      inGuild,
      author: user,
      webhookId: "1",
      system: false,
    }),
    false,
  );
});

Deno.test("同じアプリの相棒の Bot 宛てのコマンドとボタンには触れない", () => {
  const own = new Set(["start", "stop"]);
  const no = () => false;
  const yes = () => true;
  const command = (commandName: string) => ({
    isButton: no,
    isAutocomplete: no,
    isChatInputCommand: yes,
    commandName,
  });
  const button = (customId: string) => ({
    isButton: yes,
    isAutocomplete: no,
    isChatInputCommand: no,
    customId,
  });
  assertEquals(isOwnInteraction(own, command("start")), true);
  assertEquals(isOwnInteraction(own, command("通話")), false);
  assertEquals(isOwnInteraction(own, button("codex-answer:q1:0")), true);
  assertEquals(isOwnInteraction(own, button("partner:approve")), false);
  assertEquals(
    isOwnInteraction(own, {
      isButton: no,
      isAutocomplete: yes,
      isChatInputCommand: no,
      commandName: "議事録",
    }),
    false,
  );
  assertEquals(
    isOwnInteraction(own, {
      isButton: no,
      isAutocomplete: no,
      isChatInputCommand: no,
    }),
    false,
  );
});
