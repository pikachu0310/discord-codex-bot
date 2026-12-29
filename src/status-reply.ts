import type { InteractionEditReplyOptions } from "discord.js";
import { type CodexUsageStatus, formatCodexStatus } from "./codex-status.ts";
import { DISCORD } from "./constants.ts";

const OMITTED = "…（省略）";

function limitBlock(status: CodexUsageStatus, budget: number): string {
  const wrap = (text: string) => "```kotlin\n" + text + "\n```";
  const limits = formatCodexStatus(status);
  const full = wrap(limits);
  if (full.length <= budget) return full;

  // 枠名・残量・更新時刻を行ごとに残し、省略数の分を先に確保する。
  const rows = limits.split("\n");
  const note = (n: number) => `…（${n}行省略）`;
  let remaining = budget - wrap(note(rows.length)).length;
  const kept: string[] = [];
  for (const row of rows) {
    if (row.length + 1 > remaining) continue;
    kept.push(row);
    remaining -= row.length + 1;
  }
  return wrap([...kept, note(rows.length - kept.length)].join("\n"));
}

function preview(question: string, budget: number): string {
  if (question.length <= budget) return question;
  const graphemes = new Intl.Segmenter("ja", { granularity: "grapheme" });
  let text = "";
  for (const { segment } of graphemes.segment(question)) {
    if (text.length + segment.length + OMITTED.length > budget) break;
    text += segment;
  }
  // 途中で切れたメンションを除き、閉じ忘れたコードに後続の枠が入るのを防ぐ。
  return text.replace(/<@[!&]?\d*$/, "").replaceAll("`", "｀") + OMITTED;
}

export async function editStatusReply(
  interaction: {
    editReply(options: InteractionEditReplyOptions): Promise<unknown>;
  },
  question: string | null | undefined,
  state: string,
  status: CodexUsageStatus | string,
) {
  const label = "❓ 回答待ち: ";
  const details = state ? state + "\n" : "";
  const room = DISCORD.MAX_MESSAGE_LENGTH - details.length -
    (question ? label.length + 1 : 0);
  const reserved = Math.min(question?.length ?? 0, OMITTED.length);
  const body = typeof status === "string"
    ? status
    : limitBlock(status, room - reserved);
  const heading = question
    ? label + preview(question, room - body.length) + "\n"
    : "";
  await interaction.editReply({
    content: heading + details + body,
    allowedMentions: { parse: [], repliedUser: false },
  });
}
