import { assertEquals } from "std/assert/mod.ts";
import {
  convertCodexStatusTimeZone,
  formatCodexStatus,
  formatCodexStatusDelta,
  formatCodexStatusPresence,
  isCodexUpdatePrompt,
  normalizeTimeZone,
  parseCodexStatus,
  stripTerminalControlSequences,
} from "../src/codex-status.ts";

Deno.test("parseCodexStatus: Codex TUIのstatus表示から利用制限を抽出する", () => {
  const output = [
    "\x1b[2m│  5h limit:             \x1b[22m[███████████████░░░░░] 73% left\x1b[2m (resets 23:57)            │\x1b[m",
    "\x1b[2m│  Weekly limit:         \x1b[22m[█████████████████░░░] 83% left\x1b[2m                │\x1b[m",
    "\x1b[2m│                        (resets 18:06 on 17 May)                       │\x1b[m",
  ].join("\n");

  const result = parseCodexStatus(output);

  assertEquals(result.isOk(), true);
  const status = result._unsafeUnwrap();
  assertEquals(status.fiveHour, { percentLeft: 73, resets: "23:57" });
  assertEquals(status.weekly, {
    percentLeft: 83,
    resets: "18:06 on 17 May",
  });
});

Deno.test("parseCodexStatus: 5h limitがないstatus表示からWeekly limitを抽出する", () => {
  const output = [
    "\x1b[2m│  Weekly limit:         \x1b[22m[█████████████████░░░] 83% left\x1b[2m                │\x1b[m",
    "\x1b[2m│                        (resets 18:06 on 17 May)                       │\x1b[m",
  ].join("\n");

  const result = parseCodexStatus(output);

  assertEquals(result.isOk(), true);
  const status = result._unsafeUnwrap();
  assertEquals(status.fiveHour, undefined);
  assertEquals(status.weekly, {
    percentLeft: 83,
    resets: "18:06 on 17 May",
  });
});

Deno.test("formatCodexStatusDelta: 投稿前後の差分をkotlinブロック用の1行にする", () => {
  const before = {
    fiveHour: { percentLeft: 80, resets: "23:57" },
    weekly: { percentLeft: 54, resets: "18:06 on 17 May" },
    capturedAt: "2026-05-13T00:00:00.000Z",
  };
  const after = {
    fiveHour: { percentLeft: 68, resets: "23:57" },
    weekly: { percentLeft: 52, resets: "18:06 on 17 May" },
    capturedAt: "2026-05-13T00:01:00.000Z",
  };

  assertEquals(
    formatCodexStatusDelta(before, after),
    "5h limit 80% → 68% (resets 23:57)\nWeekly limit 54% → 52% (resets 18:06 on 17 May)",
  );
});

Deno.test("formatCodexStatus: /status向けにkotlinブロック用の2行にする", () => {
  assertEquals(
    formatCodexStatus({
      fiveHour: { percentLeft: 51, resets: "23:57" },
      weekly: { percentLeft: 80, resets: "18:06 on 17 May" },
      capturedAt: "2026-05-13T00:00:00.000Z",
    }),
    "5h limit: 51% left (resets 23:57)\nWeekly limit: 80% left (resets 18:06 on 17 May)",
  );
});

Deno.test("formatCodexStatus: 5h limitがない場合はWeekly limitだけを表示する", () => {
  const status = {
    weekly: { percentLeft: 80, resets: "18:06 on 17 May" },
    capturedAt: "2026-05-13T00:00:00.000Z",
  };

  assertEquals(
    formatCodexStatus(status),
    "Weekly limit: 80% left (resets 18:06 on 17 May)",
  );
  assertEquals(
    formatCodexStatusPresence(status),
    "W 80% (18:06 on 17 May)",
  );
  assertEquals(
    formatCodexStatusDelta(status, {
      ...status,
      weekly: { percentLeft: 78, resets: "18:06 on 17 May" },
    }),
    "Weekly limit 80% → 78% (resets 18:06 on 17 May)",
  );
});

Deno.test("formatCodexStatusPresence: Discord status向けに短く整形する", () => {
  assertEquals(
    formatCodexStatusPresence({
      fiveHour: { percentLeft: 73, resets: "23:57" },
      weekly: { percentLeft: 83, resets: "18:06 on 17 May" },
      capturedAt: "2026-05-13T00:00:00.000Z",
    }),
    "5h 73% (23:57) / W 83% (18:06 on 17 May)",
  );
});

Deno.test("convertCodexStatusTimeZone: UTCのreset時刻を指定タイムゾーンへ変換する", () => {
  const status = convertCodexStatusTimeZone({
    fiveHour: { percentLeft: 73, resets: "23:57" },
    weekly: { percentLeft: 83, resets: "18:06 on 17 May" },
    capturedAt: "2026-05-17T18:00:00.000Z",
  }, "Asia/Tokyo");

  assertEquals(status.fiveHour?.resets, "08:57");
  assertEquals(status.weekly.resets, "03:06 on 18 May");
});

Deno.test("normalizeTimeZone: JST/JTCをAsia/Tokyoとして扱う", () => {
  assertEquals(normalizeTimeZone("JST"), "Asia/Tokyo");
  assertEquals(normalizeTimeZone("JTC"), "Asia/Tokyo");
});

Deno.test("isCodexUpdatePrompt: Codexのupdate通知を検出する", () => {
  const output = [
    "✨ Update available! 0.134.0 -> 0.135.0",
    "› 1. Update now (runs `npm install -g @openai/codex`)",
    "2. Skip",
  ].join("\n");

  assertEquals(isCodexUpdatePrompt(output), true);
});

Deno.test("stripTerminalControlSequences: ANSI制御シーケンスを除去する", () => {
  assertEquals(
    stripTerminalControlSequences("\x1b[2m5h limit\x1b[m\x1b]0;title\x07"),
    "5h limit",
  );
});

Deno.test("parseCodexRateLimits: codexの枠を選び、usedから残量を算出する", async () => {
  const { parseCodexRateLimits } = await import("../src/codex-status.ts");
  const result = parseCodexRateLimits({
    rateLimits: {
      secondary: {
        usedPercent: 99,
        windowDurationMins: 10080,
        resetsAt: 1793318400,
      },
    },
    rateLimitsByLimitId: {
      codex: {
        primary: {
          usedPercent: 20,
          windowDurationMins: 300,
          resetsAt: 1793318400,
        },
        secondary: {
          usedPercent: 35,
          windowDurationMins: 10080,
          resetsAt: 1793404800,
        },
      },
    },
  }, "Asia/Tokyo");
  assertEquals(result.isOk(), true);
  assertEquals(result._unsafeUnwrap().fiveHour?.percentLeft, 80);
  assertEquals(result._unsafeUnwrap().weekly.percentLeft, 65);
  assertEquals(parseCodexRateLimits({}).isErr(), true);
});

Deno.test("0.177.3 のリセット時刻がnullでも週の残量は表示する", async () => {
  const { parseCodexRateLimits } = await import("../src/codex-status.ts");
  const status = parseCodexRateLimits({
    rateLimitsByLimitId: null,
    rateLimits: {
      primary: { windowDurationMins: 10080, usedPercent: 31, resetsAt: null },
      secondary: null,
    },
  });
  assertEquals(status._unsafeUnwrap().weekly, {
    percentLeft: 69,
    resets: "不明",
  });
});

Deno.test("App Server: 本体が終了し子だけが出力を保持しても切断を検出する", async () => {
  if (Deno.build.os !== "linux") return;
  const { CodexStatusProvider } = await import("../src/codex-status.ts");
  const dir = await Deno.makeTempDir();
  try {
    const path = dir + "/codex";
    await Deno.writeTextFile(
      path,
      "#!/bin/sh\nread request\nsleep 5 &\nexit 1\n",
      { mode: 0o700 },
    );
    const start = Date.now();
    const result = await new CodexStatusProvider({
      command: path,
      timeoutMs: 6000,
    }).getStatus(dir);
    assertEquals(result.isErr(), true);
    assertEquals(Date.now() - start < 3500, true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
