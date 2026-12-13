import { assertEquals } from "std/assert/mod.ts";
import { getEnv } from "../src/env.ts";

Deno.test("getEnv: 必須環境変数がある場合に成功する", () => {
  Deno.env.set("DISCORD_TOKEN", "token");
  Deno.env.set("DISCORD_ALLOWED_USER_IDS", "123, 456");
  Deno.env.set("WORK_BASE_DIR", "/tmp/work");
  Deno.env.set("CODEX_APPEND_SYSTEM_PROMPT", "system prompt");
  Deno.env.set("CODEX_STATUS_TIME_ZONE", "Asia/Tokyo");
  Deno.env.set(
    "CODEX_THREAD_NAMING_INSTRUCTIONS",
    "threadNameは英語で作成してください",
  );

  const env = getEnv();
  if (env.isErr()) {
    throw new Error("env parse failed");
  }
  assertEquals(env.value.WORK_BASE_DIR, "/tmp/work");
  assertEquals(env.value.CODEX_APPEND_SYSTEM_PROMPT, "system prompt");
  assertEquals(env.value.CODEX_STATUS_TIME_ZONE, "Asia/Tokyo");
  assertEquals(
    env.value.CODEX_THREAD_NAMING_INSTRUCTIONS,
    "threadNameは英語で作成してください",
  );
});

Deno.test("getEnv: WORK_BASE_DIRのチルダをHOMEに展開する", () => {
  Deno.env.set("DISCORD_TOKEN", "token");
  Deno.env.set("DISCORD_ALLOWED_USER_IDS", "123, 456");
  Deno.env.set("WORK_BASE_DIR", "~/codex-bot-work");
  Deno.env.set("HOME", "/home/test-user");

  const env = getEnv();
  if (env.isErr()) {
    throw new Error("env parse failed");
  }
  assertEquals(env.value.WORK_BASE_DIR, "/home/test-user/codex-bot-work");
});

Deno.test("利用者の明示が必須で、部分一致や混在したワイルドカードを許さない", () => {
  Deno.env.set("DISCORD_TOKEN", "token");
  Deno.env.set("WORK_BASE_DIR", "/tmp/work");
  Deno.env.delete("DISCORD_ALLOWED_USER_IDS");
  assertEquals(
    getEnv()._unsafeUnwrapErr().variable,
    "DISCORD_ALLOWED_USER_IDS",
  );
  Deno.env.set("DISCORD_ALLOWED_USER_IDS", "123,*");
  assertEquals(getEnv().isErr(), true);
  Deno.env.set("DISCORD_ALLOWED_USER_IDS", " * ");
  assertEquals(
    getEnv()._unsafeUnwrap().DISCORD_ALLOWED_USER_IDS.has("*"),
    true,
  );
  Deno.env.set("DISCORD_ALLOWED_USER_IDS", "123, 456");
  const ids = getEnv()._unsafeUnwrap().DISCORD_ALLOWED_USER_IDS;
  assertEquals(ids.has("12"), false);
  assertEquals(ids.has("456"), true);
});
