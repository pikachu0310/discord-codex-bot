import { spawnCodex } from "./utils/codex-process.ts";
import { err, ok, Result } from "neverthrow";
import { AppServerConnection } from "./worker/codex-executor.ts";

export interface CodexUsageLimit {
  percentLeft: number;
  resets: string;
}

interface UsageWindow {
  id: string;
  minutes: number;
  limit: CodexUsageLimit;
  reset: ReturnType<typeof parseResetTimeAsUtc>;
}

export interface CodexUsageStatus {
  windows?: UsageWindow[];
  afterCliUpdate?: boolean;
  fiveHour?: CodexUsageLimit;
  weekly?: CodexUsageLimit;
  capturedAt: string;
}

export type CodexStatusError =
  | { type: "COMMAND_FAILED"; code: number; output: string }
  | { type: "COMMAND_TIMEOUT"; output: string }
  | { type: "PARSE_FAILED"; output: string }
  | { type: "UPDATE_REQUIRED"; output: string }
  | { type: "STATUS_UNAVAILABLE"; error: string };

interface CodexStatusProviderOptions {
  command?: string;
  timeoutMs?: number;
  timeZone?: string;
}
const ESCAPE = String.fromCharCode(27);
const BELL = String.fromCharCode(7);
const OSC_SEQUENCE_PATTERN = new RegExp(
  `${ESCAPE}\\][^${BELL}]*(?:${BELL}|${ESCAPE}\\\\)`,
  "g",
);
const CSI_SEQUENCE_PATTERN = new RegExp(
  `${ESCAPE}\\[[0-?]*[ -/]*[@-~]`,
  "g",
);
const TERMINAL_MODE_PATTERN = new RegExp(`${ESCAPE}[=>][0-?]*`, "g");
const MONTHS = new Map([
  ["jan", 0],
  ["feb", 1],
  ["mar", 2],
  ["apr", 3],
  ["may", 4],
  ["jun", 5],
  ["jul", 6],
  ["aug", 7],
  ["sep", 8],
  ["oct", 9],
  ["nov", 10],
  ["dec", 11],
]);

export class CodexStatusProvider {
  constructor(private readonly options: CodexStatusProviderOptions = {}) {}

  async getStatus(
    cwd: string,
  ): Promise<Result<CodexUsageStatus, CodexStatusError>> {
    let connection: AppServerConnection | undefined;
    try {
      const process = spawnCodex(["app-server"], cwd, this.options.command);
      connection = new AppServerConnection(
        process,
        () => {},
        () => {},
        this.options.timeoutMs ?? 9000,
      );
      await connection.request("initialize", {
        clientInfo: { name: "discord_codex_status", version: "1.0.0" },
      });
      await connection.write({ method: "initialized", params: {} });
      return parseCodexRateLimits(
        await connection.request("account/rateLimits/read", {}),
        normalizeTimeZone(this.options.timeZone) ?? "UTC",
      );
    } catch (error) {
      return err({
        type: "STATUS_UNAVAILABLE",
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      await connection?.dispose();
    }
  }
}

export function parseCodexRateLimits(
  response: Record<string, unknown>,
  timeZone = "UTC",
  now = new Date(),
): Result<CodexUsageStatus, CodexStatusError> {
  type Window = {
    usedPercent: number;
    windowDurationMins: number | null;
    resetsAt: number | null;
  };
  type Bucket = {
    limitId?: string | null;
    primary?: Window | null;
    secondary?: Window | null;
  };
  const buckets = response.rateLimitsByLimitId as Record<string, Bucket> | null;
  const legacy = response.rateLimits as Bucket | undefined;
  const entries = Object.entries(buckets ?? {});
  if (!entries.length && legacy) {
    entries.push([legacy.limitId ?? "codex", legacy]);
  }

  const windows: UsageWindow[] = [];
  for (const [id, bucket] of entries) {
    for (const w of [bucket?.primary, bucket?.secondary]) {
      const minutes = w?.windowDurationMins;
      if (
        !w || minutes == null || minutes <= 0 || !Number.isInteger(minutes) ||
        !Number.isFinite(w.usedPercent)
      ) continue;
      const date = typeof w.resetsAt === "number"
        ? new Date(w.resetsAt * 1000)
        : undefined;
      const known = date && Number.isFinite(date.getTime());
      windows.push({
        id,
        minutes,
        reset: known ? { date, hasDate: true } : null,
        limit: {
          percentLeft: Math.max(0, Math.min(100, 100 - w.usedPercent)),
          resets: known ? formatDateTimeInZone(date, timeZone) : "不明",
        },
      });
    }
  }
  if (!windows.length) {
    return err({
      type: "STATUS_UNAVAILABLE",
      error: "利用枠を取得できませんでした。",
    });
  }
  windows.sort((a, b) =>
    Number(b.id === "codex") - Number(a.id === "codex") ||
    a.id.localeCompare(b.id) || a.minutes - b.minutes
  );
  return ok(usageStatus(windows, { capturedAt: now.toISOString() }));
}

// 従来の単一枠の参照先には、先頭の枠の値だけを使う。
function usageStatus(
  windows: UsageWindow[],
  status: CodexUsageStatus,
): CodexUsageStatus {
  const first = windows.filter((w) => w.id === windows[0].id);
  return {
    ...status,
    windows,
    fiveHour: first.find((w) => w.minutes === 300)?.limit,
    weekly: first.find((w) => w.minutes === 10080)?.limit,
  };
}

export function parseCodexStatus(
  output: string,
): Result<CodexUsageStatus, CodexStatusError> {
  const cleaned = stripTerminalControlSequences(output).replace(/\s+/g, " ");
  const fiveHour = parseLimit(cleaned, "5h limit");
  const weekly = parseLimit(cleaned, "Weekly limit");

  if (!weekly) {
    return err({ type: "PARSE_FAILED", output });
  }

  return ok({
    fiveHour: fiveHour ?? undefined,
    weekly,
    capturedAt: new Date().toISOString(),
  });
}

export function normalizeTimeZone(timeZone?: string): string | undefined {
  const trimmed = timeZone?.trim();
  if (!trimmed) return undefined;
  const upper = trimmed.toUpperCase();
  if (upper === "JST" || upper === "JTC") return "Asia/Tokyo";
  if (upper === "UTC" || upper === "Z") return "UTC";
  return trimmed;
}

export function convertCodexStatusTimeZone(
  status: CodexUsageStatus,
  timeZone: string,
): CodexUsageStatus {
  const windows = statusWindows(status).map((w) => {
    if (!w.reset) return w;
    const format = w.reset.hasDate ? formatDateTimeInZone : formatTimeInZone;
    try {
      const resets = format(w.reset.date, timeZone);
      return { ...w, limit: { ...w.limit, resets } };
    } catch {
      return w;
    }
  });
  return usageStatus(windows, status);
}

function parseResetTimeAsUtc(
  resets: string,
  capturedAt: string,
): { date: Date; hasDate: boolean } | null {
  const match = resets.match(
    /^(\d{1,2}):(\d{2})(?: on (\d{1,2}) ([A-Za-z]+))?$/,
  );
  if (!match) return null;

  const captured = new Date(capturedAt);
  if (Number.isNaN(captured.getTime())) return null;

  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;

  if (match[3] && match[4]) {
    const month = MONTHS.get(match[4].slice(0, 3).toLowerCase());
    if (month === undefined) return null;
    let date = new Date(Date.UTC(
      captured.getUTCFullYear(),
      month,
      Number(match[3]),
      hour,
      minute,
    ));
    if (date.getTime() < captured.getTime()) {
      date = new Date(Date.UTC(
        captured.getUTCFullYear() + 1,
        month,
        Number(match[3]),
        hour,
        minute,
      ));
    }
    return { date, hasDate: true };
  }

  let date = new Date(Date.UTC(
    captured.getUTCFullYear(),
    captured.getUTCMonth(),
    captured.getUTCDate(),
    hour,
    minute,
  ));
  if (date.getTime() < captured.getTime()) {
    date = new Date(date.getTime() + 24 * 60 * 60 * 1000);
  }
  return { date, hasDate: false };
}

function formatTimeInZone(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

function formatDateTimeInZone(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const value = (type: string) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${value("hour")}:${value("minute")} on ${value("day")} ${
    value("month")
  }`;
}

function parseLimit(text: string, label: string): CodexUsageLimit | null {
  const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(
    `${escapedLabel}:\\s*(?:\\[[^\\]]+\\]\\s*)?(\\d+)% left[\\s│]*\\(resets ([^)]+)\\)`,
    "i",
  ).exec(text);
  if (!match) return null;

  return {
    percentLeft: Number(match[1]),
    resets: match[2].trim(),
  };
}

export function stripTerminalControlSequences(text: string): string {
  return text
    .replace(OSC_SEQUENCE_PATTERN, "")
    .replace(CSI_SEQUENCE_PATTERN, "")
    .replace(TERMINAL_MODE_PATTERN, "")
    .split("")
    .filter((char) => {
      const codePoint = char.codePointAt(0) ?? 0;
      return codePoint === 10 || codePoint === 13 ||
        codePoint === 9 || codePoint >= 32;
    })
    .join("");
}

export function isCodexUpdatePrompt(output: string): boolean {
  const cleaned = stripTerminalControlSequences(output).replace(/\s+/g, " ");
  return cleaned.includes("Update available!") &&
    cleaned.includes("codex") &&
    (cleaned.includes("Update now") ||
      cleaned.includes("npm install -g @openai/codex") ||
      cleaned.includes("codex update"));
}

function statusWindows(status: CodexUsageStatus): UsageWindow[] {
  if (status.windows) return status.windows;
  const windows: UsageWindow[] = [];
  const add = (minutes: number, limit?: CodexUsageLimit) => {
    if (!limit) return;
    const reset = parseResetTimeAsUtc(limit.resets, status.capturedAt);
    windows.push({ id: "codex", minutes, limit, reset });
  };
  add(300, status.fiveHour);
  add(10080, status.weekly);
  return windows;
}

function formatWindows(
  status: CodexUsageStatus,
  presence: boolean,
  before?: CodexUsageStatus,
): string {
  const windows = statusWindows(status);
  const previous = before ? statusWindows(before) : [];
  const multiple = windows.some((w) => w.id !== windows[0].id);
  const lines = windows.map(({ id, minutes, limit, reset }) => {
    const prefix = multiple ? `[${id}] ` : "";
    const weekly = presence ? "W" : "Weekly";
    const duration = minutes === 300
      ? "5h"
      : minutes === 10080
      ? weekly
      : `${minutes}m`;
    const label = prefix + duration;
    if (presence) {
      return `${label} ${limit.percentLeft}%` +
        (multiple ? "" : ` (${limit.resets})`);
    }
    const prior = previous.find((w) => w.id === id && w.minutes === minutes);
    // 更新予定の揺れは2秒まで。早い方の更新時刻に達したら比較しない。
    const prevMs = prior?.reset?.date.getTime();
    const nextMs = reset?.date.getTime();
    const comparable = prior && prevMs !== undefined && nextMs !== undefined &&
      Math.abs(prevMs - nextMs) <= 2_000 &&
      Math.min(prevMs, nextMs) > Date.parse(status.capturedAt);
    const value = comparable
      ? ` ${prior.limit.percentLeft}% → ${limit.percentLeft}%`
      : `: ${limit.percentLeft}% left`;
    return `${label} limit${value} (resets ${limit.resets})`;
  });
  return lines.join(presence ? " / " : "\n");
}

export function formatCodexStatus(status: CodexUsageStatus): string {
  return formatWindows(status, false);
}

export function formatCodexStatusPresence(status: CodexUsageStatus): string {
  const text = formatWindows(status, true);
  return text.length <= 128 ? text : "Codex 利用枠は /status で確認";
}

export function formatCodexStatusDelta(
  before: CodexUsageStatus,
  after: CodexUsageStatus,
): string {
  return formatWindows(after, false, after.afterCliUpdate ? undefined : before);
}
