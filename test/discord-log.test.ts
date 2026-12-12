import { assertEquals } from "std/assert/mod.ts";
import { formatDiscordSendLog } from "../src/utils/discord-log.ts";
Deno.test("Discord送信ログはIDと文字数だけを記録する", () => {
  assertEquals(formatDiscordSendLog("123", 20), "[Discord] thread=123 sent=20");
});
