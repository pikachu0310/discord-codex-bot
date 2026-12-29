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

const CODE_BLOCK_REGEX = /(```[\s\S]*?```)(\s*)/g;

function isSendableDiscordContent(content: string): boolean {
  return content.trim().length > 0;
}

function splitTextSegment(
  text: string,
  chunkSize: number,
): string[] {
  const pieces: string[] = [];
  const lastContent = text.trimEnd().length;
  let start = 0;

  while (start < text.length) {
    let end = Math.min(start + chunkSize, text.length);
    // 最後に改行だけのメッセージを残さない。
    if (end < text.length && end >= lastContent && lastContent > start + 2) {
      end = lastContent - 1;
    }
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

    pieces.push(slice);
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

    if (start < body.length && !slice.endsWith("\n")) {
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

  const chunks: string[] = [];
  function append(piece: string) {
    const last = chunks.length - 1;
    if (last >= 0 && chunks[last].length + piece.length <= chunkSize) {
      chunks[last] += piece;
    } else {
      chunks.push(piece);
    }
  }

  let lastIndex = 0;
  for (const match of content.matchAll(CODE_BLOCK_REGEX)) {
    const text = content.slice(lastIndex, match.index);
    const [block, code, spaces] = match;
    // 収まらない空白は次の説明へ回す。末尾なら折り返しに含める。
    const tail = match.index + block.length === content.length
      ? spaces
      : spaces.slice(0, Math.max(0, chunkSize - code.length));
    const group = code + tail;
    lastIndex = match.index + group.length;

    if (text.length + group.length <= chunkSize) {
      append(text + group);
      continue;
    }
    splitTextSegment(text, chunkSize).forEach(append);
    const last = chunks.at(-1);
    const available = chunkSize - (last && !last.trim() ? last.length : 0);
    if (group.length <= available) {
      append(group);
    } else {
      splitCodeBlockSegment(code, Math.max(2, available - tail.length)).forEach(
        append,
      );
      splitTextSegment(tail, chunkSize).forEach(append);
    }
  }

  splitTextSegment(content.slice(lastIndex), chunkSize).forEach(append);
  return chunks.filter(isSendableDiscordContent);
}
