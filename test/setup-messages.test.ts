import { assertEquals, assertStringIncludes } from "std/assert/mod.ts";
import { buildInviteUrl, explainLoginError } from "../src/setup-messages.ts";
import { formatSystemCheckResults } from "../src/system-check.ts";
import { exec } from "../src/utils/exec.ts";

Deno.test("ログインの失敗は、設定で直せるものだけ次の操作を案内する", () => {
  const token = Object.assign(new Error("An invalid token was provided."), {
    code: "TokenInvalid",
  });
  assertStringIncludes(explainLoginError(token)!, "DISCORD_TOKEN");
  // @discordjs/ws は Intent の不足を code のない Error で知らせる
  assertStringIncludes(
    explainLoginError(new Error("Used disallowed intents"))!,
    "Message Content Intent",
  );
  assertEquals(explainLoginError(new Error("network")), null);
  assertEquals(explainLoginError("Used disallowed intents"), null);
});

Deno.test("招待URLはREADMEに書いた権限だけを求める", () => {
  const url = new URL(buildInviteUrl("123"));
  assertEquals(url.searchParams.get("client_id"), "123");
  assertEquals(url.searchParams.get("scope"), "bot applications.commands");
  assertEquals(url.searchParams.get("permissions"), "326417583168");
});

Deno.test("足りないコマンドだけ、入れ方を案内する", () => {
  const text = formatSystemCheckResults([
    { command: "git", available: true, version: "git version 2" },
    { command: "rsync", available: false },
  ], ["rsync"]);
  assertStringIncludes(text, "✅ git (git version 2)");
  assertStringIncludes(text, "❌ rsync");
  assertStringIncludes(text, "apt install rsync");
  assertEquals(text.includes("git-scm.com"), false);
});

Deno.test("gitは端末で認証の入力を待たない", async () => {
  const result = await exec("sh", ["-c", "echo $GIT_TERMINAL_PROMPT"]);
  assertEquals(result._unsafeUnwrap().output.trim(), "0");
});
