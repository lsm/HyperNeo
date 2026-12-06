import type { WorkExchangeEntry, WorkInput } from './types.ts';

export const RECENT_INPUTS = 8;
export const INPUTS_AFTER = 50;
const INPUT_TEXT_LIMIT = 160;
const EXCHANGE_TEXT_LIMIT = 4_000;
const EXCHANGE_ENTRIES = 40;
const TURN_REPLY_LIMIT = 12_000;
const TURN_REPLY_HEAD = 2_000;
export const TURN_REPLIES = 39;

export function workEntryTime(timestamp: unknown): number | undefined {
  const at = Date.parse(String(timestamp));
  return Number.isFinite(at) ? at : undefined;
}

export const WORK_AGENT_INPUT = '[HyperNeo agent input]';

export function workInput(
  at: number | undefined,
  text: string,
  human?: boolean,
  inputId?: string
): WorkInput | null {
  const plain = text.replace(/\s+/g, ' ').trim();
  return at !== undefined && plain
    ? {
        at,
        text: plain.slice(0, INPUT_TEXT_LIMIT),
        ...(inputId ? { inputId } : {}),
        ...(human === undefined ? {} : { human }),
      }
    : null;
}

export function workInputWindowIsFull(inputs: readonly WorkInput[], since?: number): boolean {
  return inputs.length >= (since === undefined ? RECENT_INPUTS : INPUTS_AFTER);
}

export function recentWorkInputs(inputs: readonly WorkInput[], since?: number): WorkInput[] {
  return since === undefined
    ? inputs.slice(-RECENT_INPUTS)
    : inputs.filter((input) => input.at > since).slice(0, INPUTS_AFTER);
}

export function turnReply(texts: readonly string[]): string | null {
  const whole = texts.join('\n\n').trim();
  if (whole.length <= TURN_REPLY_LIMIT) return whole || null;
  const head = `${texts[0].trim().slice(0, TURN_REPLY_HEAD)}\n\n(…)\n\n`;
  return `${head}${whole.slice(head.length - TURN_REPLY_LIMIT).trim()}`;
}

export function turnReplies(replies: readonly WorkExchangeEntry[]): WorkExchangeEntry[] {
  return replies.length <= TURN_REPLIES
    ? [...replies]
    : [replies[0], ...replies.slice(1 - TURN_REPLIES)];
}

export interface WorkExchange {
  entries: WorkExchangeEntry[];
  cut: boolean;
}

export function exchangeEntry(
  at: number | undefined,
  role: WorkExchangeEntry['role'],
  text: string,
  since: number
): WorkExchangeEntry | null {
  const trimmed = text.trim();
  return at !== undefined && at > since && trimmed
    ? { at, role, text: trimmed.slice(0, EXCHANGE_TEXT_LIMIT) }
    : null;
}

export function boundExchange(entries: WorkExchangeEntry[], cut: boolean): WorkExchange {
  return entries.length <= EXCHANGE_ENTRIES
    ? { entries, cut }
    : { entries: entries.slice(-EXCHANGE_ENTRIES), cut: true };
}

export function withExchange(exchange: WorkExchange | undefined) {
  return exchange
    ? { exchange: exchange.entries, ...(exchange.cut ? { exchangeCut: true } : {}) }
    : {};
}
