import { DISCORD } from "../constants.ts";
import { type MessageCreateOptions, MessageFlags } from "discord.js";

export function buildDiscordMessages(
  content: string,
  senderId: string,
  notification?: "question" | "complete",
): MessageCreateOptions[] {
  if (!content.trim()) return [];
  const header = notification === "question"
    ? "codexから質問があります❗"
    : "codexの作業が完了しました❗";
  const text = notification
    ? `${header} <@${senderId}>\n\n${content}`
    : content;
  return splitIntoDiscordChunks(text).map((chunk, index) => {
    const notify = !!notification && index === 0;
    return {
      content: chunk,
      allowedMentions: {
        parse: [],
        users: notify ? [senderId] : [],
        repliedUser: false,
      },
      ...(notify ? {} : { flags: MessageFlags.SuppressNotifications }),
    };
  });
}

const CODE_BLOCK_REGEX = /```[\s\S]*?```/g;

function isSendableDiscordContent(content: string): boolean {
  return content.trim().length > 0;
}

function splitTextSegment(
  text: string,
  chunkSize: number,
): string[] {
  const pieces: string[] = [];
  let start = 0;

  while (start < text.length) {
    let end = Math.min(start + chunkSize, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    let slice = text.slice(start, end);

    if (end < text.length) {
      // 優先的に改行やスペースで区切る
      const newlineIndex = slice.lastIndexOf("\n");
      const spaceIndex = slice.lastIndexOf(" ");
      const splitIndex = Math.max(newlineIndex, spaceIndex);

      if (splitIndex > -1 && splitIndex > slice.length * 0.5) {
        slice = text.slice(start, start + splitIndex + 1);
        start += splitIndex + 1;
      } else {
        start = end;
      }
    } else {
      start = end;
    }

    if (isSendableDiscordContent(slice)) {
      pieces.push(slice);
    }
  }

  return pieces;
}

function splitCodeBlockSegment(
  segment: string,
  chunkSize: number,
): string[] {
  const pieces: string[] = [];

  const firstLineEnd = segment.indexOf("\n");
  if (
    firstLineEnd < 0 || firstLineEnd + 7 > chunkSize || !segment.endsWith("```")
  ) return splitTextSegment(segment, chunkSize);
  const header = firstLineEnd !== -1 ? segment.slice(0, firstLineEnd) : "```";
  const closingIndex = segment.lastIndexOf("```");
  const body = closingIndex !== -1
    ? segment.slice(firstLineEnd + 1, closingIndex)
    : segment.slice(firstLineEnd + 1);

  const perChunkLimit = Math.max(
    1,
    chunkSize - (header.length + 2 + 3), // header + newline + closing ```
  );

  if (body.length <= perChunkLimit) {
    const bodyWithNewline = body.endsWith("\n") ? body : `${body}\n`;
    const chunk = `${header}\n${bodyWithNewline}\`\`\``;
    if (isSendableDiscordContent(chunk)) {
      pieces.push(chunk);
    }
    return pieces;
  }

  let start = 0;
  while (start < body.length) {
    let end = Math.min(start + perChunkLimit, body.length);
    if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1])) end--;
    let slice = body.slice(start, end);

    if (end < body.length) {
      const newlineIndex = slice.lastIndexOf("\n");
      if (newlineIndex > -1 && newlineIndex > slice.length * 0.5) {
        slice = body.slice(start, start + newlineIndex + 1);
        start += newlineIndex + 1;
      } else {
        start = end;
      }
    } else {
      start = end;
    }

    if (!slice.endsWith("\n")) {
      slice = `${slice}\n`;
    }

    const chunk = `${header}\n${slice}\`\`\``;
    if (isSendableDiscordContent(chunk)) {
      pieces.push(chunk);
    }
  }

  return pieces;
}

export function splitIntoDiscordChunks(
  content: string,
  chunkSize: number = DISCORD.MESSAGE_CHUNK_LENGTH,
): string[] {
  if (!Number.isInteger(chunkSize) || chunkSize < 2) {
    throw new RangeError("Invalid Discord chunk size");
  }
  if (!isSendableDiscordContent(content)) {
    return [];
  }

  if (content.length <= chunkSize) {
    return [content];
  }

  const segments: string[] = [];
  let lastIndex = 0;
  for (const match of content.matchAll(CODE_BLOCK_REGEX)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      segments.push(content.slice(lastIndex, index));
    }
    segments.push(match[0]);
    lastIndex = index + match[0].length;
  }

  if (lastIndex < content.length) {
    segments.push(content.slice(lastIndex));
  }

  const chunks: string[] = [];

  for (const segment of segments) {
    if (segment.startsWith("```")) {
      const codeChunks = splitCodeBlockSegment(segment, chunkSize);
      chunks.push(...codeChunks);
    } else {
      const textChunks = splitTextSegment(segment, chunkSize);
      chunks.push(...textChunks);
    }
  }

  return chunks;
}
