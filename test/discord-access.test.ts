import { assertEquals } from "std/assert/mod.ts";
import { canUseBot } from "../src/utils/discord-access.ts";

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
