import { workEntryTime } from './work-messages.ts';

export const INJECTED_INPUT = /^<([a-z_]+)>[\s\S]*<\/\1>$/;

export function parseLine(
  line: string
): { type?: unknown; payload?: Record<string, unknown>; timestamp?: unknown } | null {
  try {
    const entry = JSON.parse(line) as {
      type?: unknown;
      payload?: Record<string, unknown>;
      timestamp?: unknown;
    };
    return entry && typeof entry === 'object' ? entry : null;
  } catch {
    return null;
  }
}

export function messageText(payload: Record<string, unknown>, role: string): string | null {
  if (payload.type !== 'message' || payload.role !== role) return null;
  const parts = Array.isArray(payload.content) ? payload.content : [];
  const text = parts
    .flatMap((part) =>
      part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
        ? [(part as { text: string }).text]
        : []
    )
    .join('\n')
    .trim();
  return text || null;
}

export function codexUserInput(
  entry: ReturnType<typeof parseLine>
): { id: string; text: string; at: number | undefined } | null {
  const payload = entry?.type === 'response_item' ? (entry.payload ?? {}) : null;
  const text = payload ? messageText(payload, 'user') : null;
  if (!payload || text === null || INJECTED_INPUT.test(text) || typeof payload.id !== 'string')
    return null;
  return payload.id ? { id: payload.id, text, at: workEntryTime(entry?.timestamp) } : null;
}

export function codexClientInput(entry: ReturnType<typeof parseLine>) {
  const payload = entry?.payload;
  if (entry?.type !== 'event_msg' || payload?.type !== 'item_completed') return null;
  const item = payload.item as
    | { type?: unknown; client_id?: unknown; content?: unknown }
    | undefined;
  if (item?.type !== 'UserMessage' || typeof item.client_id !== 'string' || !item.client_id)
    return null;
  return {
    id: item.client_id,
    content: item.content,
    turnId: typeof payload.turn_id === 'string' ? payload.turn_id : null,
    at: workEntryTime(entry.timestamp),
  };
}

function compactDecodedToolOutput(line: string): string {
  if (!line.includes('"function_call_output"') && !line.includes('"custom_tool_call_output"'))
    return line;
  const entry = parseLine(line);
  const kind = entry?.payload?.type;
  if (
    entry?.type !== 'response_item' ||
    (kind !== 'function_call_output' && kind !== 'custom_tool_call_output')
  )
    return line;
  return JSON.stringify({
    type: entry.type,
    timestamp: entry.timestamp,
    payload: { type: kind },
  });
}

const MIN_PROJECTED_OUTPUT_BYTES = 4096;
const MAX_TOOL_OUTPUT_HEADER_BYTES = 1024;
const OUTPUT_KEY = Buffer.from(',"output":"');
const JSON_STRING_TOKEN = String.raw`"[^"\\\x00-\x1f]*(?:\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})[^"\\\x00-\x1f]*)*"`;
const TOOL_OUTPUT_PREFIX = new RegExp(
  `^(?:\\{"timestamp":(${JSON_STRING_TOKEN}),"type":"response_item"` +
    `|\\{"type":"response_item"(?:,"timestamp":(${JSON_STRING_TOKEN}))?),` +
    `"payload":\\{"type":"(function_call_output|custom_tool_call_output)"` +
    `(?:,"call_id":${JSON_STRING_TOKEN})?$`
);

const HIGH_BYTE_BITS = 0x80808080;

function hasZeroByte(word: number): boolean {
  return ((word - 0x01010101) & ~word & HIGH_BYTE_BITS) !== 0;
}

function hasJsonStringSpecialByte(word: number): boolean {
  return (
    ((word - 0x20202020) & ~word & HIGH_BYTE_BITS) !== 0 ||
    hasZeroByte(word ^ 0x22222222) ||
    hasZeroByte(word ^ 0x5c5c5c5c)
  );
}

function validJsonStringBytes(bytes: Buffer, start: number, end: number): boolean {
  const firstWord = start + ((-bytes.byteOffset - start) & 3);
  const count = Math.max(0, Math.floor((end - firstWord) / 4));
  const words = count
    ? new Uint32Array(bytes.buffer, bytes.byteOffset + firstWord, count)
    : undefined;
  let at = start;
  while (at < end) {
    if (words && at >= firstWord && ((at - firstWord) & 3) === 0) {
      let word = (at - firstWord) >> 2;
      while (word < count && !hasJsonStringSpecialByte(words[word])) word++;
      at = firstWord + word * 4;
      if (at === end) break;
    }
    const byte = bytes[at++];
    if (byte < 32 || byte === 34) return false;
    if (byte !== 92) continue;
    const escaped = bytes[at++];
    if (at > end) return false;
    if (escaped === 117) {
      if (at + 4 > end) return false;
      for (const stop = at + 4; at < stop; ) {
        const hex = bytes[at++];
        if (!(hex >= 48 && hex <= 57) && !(hex >= 65 && hex <= 70) && !(hex >= 97 && hex <= 102))
          return false;
      }
    } else if (
      escaped !== 34 &&
      escaped !== 47 &&
      escaped !== 92 &&
      escaped !== 98 &&
      escaped !== 102 &&
      escaped !== 110 &&
      escaped !== 114 &&
      escaped !== 116
    )
      return false;
  }
  return true;
}

function projectSerializedToolOutput(bytes: Buffer): string | undefined {
  if (bytes.length < MIN_PROJECTED_OUTPUT_BYTES || bytes[0] !== 123) return undefined;
  const end = bytes.length - 3;
  if (bytes[end] !== 34 || bytes[end + 1] !== 125 || bytes[end + 2] !== 125) return undefined;
  const key = bytes.subarray(0, MAX_TOOL_OUTPUT_HEADER_BYTES).indexOf(OUTPUT_KEY);
  if (key === -1 || key + OUTPUT_KEY.length > end) return undefined;
  const prefix = bytes.toString('utf8', 0, key);
  const match = TOOL_OUTPUT_PREFIX.exec(prefix);
  if (
    !match ||
    match[0].length !== prefix.length ||
    !validJsonStringBytes(bytes, key + OUTPUT_KEY.length, end)
  )
    return undefined;
  const timestamp = match[1] ?? match[2];
  const time = timestamp === undefined ? '' : `,"timestamp":${timestamp}`;
  return `{"type":"response_item"${time},"payload":{"type":"${match[3]}"}}`;
}

export function compactCodexStatusLine(line: Buffer): string {
  return projectSerializedToolOutput(line) ?? compactDecodedToolOutput(line.toString('utf8'));
}
