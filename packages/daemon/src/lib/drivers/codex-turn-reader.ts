import { open } from 'node:fs/promises';
import { z } from 'zod';
import { readTurnUrls } from '../../storage/hyperneo-turn-facts-read.ts';
import { codexUserInput, parseLine } from './codex-rollout-lines.ts';
import type { WorkTurnFact } from './types.ts';
import { workEntryTime } from './work-messages.ts';

const TURNS_PER_READ = 10;
const READ_BYTES = 1024 * 1024;
const TOOL_OUTPUTS = new Set(['function_call_output', 'custom_tool_call_output']);

const tokens = z.number().int().nonnegative();
const TokenTotals = z.object({
  input_tokens: tokens,
  cached_input_tokens: tokens.default(0),
  cache_write_input_tokens: tokens.default(0),
  output_tokens: tokens,
});
const NativeUsage = z.object({
  response_id: z.string().min(1),
  usage: TokenTotals,
  turn_token_usage: TokenTotals.optional(),
});
type TokenTotals = z.infer<typeof TokenTotals>;
type CodexCall = TokenTotals & { model: string };

export type CodexOpenTurn = {
  id: string;
  startedAt: number;
  lastAt: number;
  inputs: string[];
  urls: Set<string>;
  complete: boolean;
  model?: string;
  calls: Map<string, CodexCall>;
  lastInput?: number;
  missingUsage?: true;
  reportedTotals?: TokenTotals;
};

type Folded = { turn: CodexOpenTurn | null; fact?: WorkTurnFact };

const textUrls = (text: unknown) =>
  text ? readTurnUrls([typeof text === 'string' ? text : JSON.stringify(text)]) : [];

const withUrls = (turn: CodexOpenTurn, text: unknown): CodexOpenTurn => ({
  ...turn,
  urls: new Set([...turn.urls, ...textUrls(text)]),
});

function turnUsage(turn: CodexOpenTurn, complete: boolean): WorkTurnFact['usage'] {
  const first = turn.calls.values().next().value?.input_tokens;
  if (first === undefined) return undefined;
  const models = new Map<string, NonNullable<WorkTurnFact['usage']>['models'][number]>();
  let peak = first;
  const counted = {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
  };
  for (const call of turn.calls.values()) {
    const totals = models.get(call.model) ?? {
      model: call.model,
      rounds: 0,
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    };
    totals.rounds++;
    totals.input += call.input_tokens - call.cached_input_tokens - call.cache_write_input_tokens;
    totals.cacheRead += call.cached_input_tokens;
    totals.cacheWrite += call.cache_write_input_tokens;
    totals.output += call.output_tokens;
    peak = Math.max(peak, call.input_tokens);
    models.set(call.model, totals);
    counted.input_tokens += call.input_tokens;
    counted.cached_input_tokens += call.cached_input_tokens;
    counted.cache_write_input_tokens += call.cache_write_input_tokens;
    counted.output_tokens += call.output_tokens;
  }
  return {
    models: [...models.values()],
    context: { first, peak, ...(turn.lastInput === undefined ? {} : { last: turn.lastInput }) },
    usageComplete:
      complete &&
      !turn.missingUsage &&
      Object.entries(turn.reportedTotals ?? {}).every(
        ([field, total]) => counted[field as keyof TokenTotals] === total
      ),
  };
}

const turnFact = (
  turn: CodexOpenTurn,
  ended: string,
  endedAt: number,
  complete: boolean,
  offset: number,
  finalUrls: string[] = []
): WorkTurnFact => {
  const usage = turnUsage(turn, complete);
  return {
    id: turn.id,
    startedAt: turn.startedAt,
    endedAt,
    ended,
    inputs: turn.inputs,
    urls: [...turn.urls],
    finalUrls,
    complete,
    cursor: JSON.stringify({ seq: offset, consumed: 0 }),
    ...(usage ? { usage } : {}),
  };
};

export function foldCodexTurnLine(
  open: CodexOpenTurn | null,
  line: string,
  lineStart: number,
  lineEnd: number
): Folded {
  if (!line.trim()) return { turn: open };
  const entry = parseLine(line);
  if (!entry) return { turn: open && { ...open, complete: false } };
  const payload = entry.payload ?? {};
  const at = workEntryTime(entry.timestamp);
  const turn = open && { ...open, lastAt: at ?? open.lastAt };
  if (entry.type === 'event_msg' && payload.type === 'task_started' && at !== undefined) {
    const id = typeof payload.turn_id === 'string' && payload.turn_id ? payload.turn_id : `${at}`;
    const next = { id, startedAt: at, lastAt: at, inputs: [], urls: new Set<string>() };
    return {
      turn: { ...next, complete: true, calls: new Map() },
      ...(open ? { fact: turnFact(open, 'unknown', open.lastAt, false, lineStart) } : {}),
    };
  }
  if (!turn) return { turn: null };
  if (entry.type === 'turn_context' && payload.turn_id === turn.id) {
    const model = typeof payload.model === 'string' && payload.model ? payload.model : undefined;
    return { turn: { ...turn, model } };
  }
  if (entry.type === 'token_usage_record' && payload.turn_id === turn.id) {
    const call = NativeUsage.safeParse(payload);
    const model = turn.model ?? (typeof payload.model === 'string' ? payload.model : undefined);
    if (!call.success || !model) return { turn: { ...turn, missingUsage: true } };
    const { response_id, usage, turn_token_usage } = call.data;
    if (usage.cached_input_tokens + usage.cache_write_input_tokens > usage.input_tokens)
      return { turn: { ...turn, missingUsage: true } };
    const reportedTotals = turn_token_usage ?? turn.reportedTotals;
    if (turn.calls.has(response_id)) return { turn: { ...turn, reportedTotals } };
    turn.calls.set(response_id, { ...usage, model });
    return { turn: { ...turn, lastInput: usage.input_tokens, reportedTotals } };
  }
  if (entry.type === 'compacted') return { turn: { ...turn, lastInput: undefined } };
  if (entry.type === 'event_msg' && payload.type === 'task_complete') {
    const final = withUrls(turn, payload.last_agent_message);
    const ended = payload.error ? 'errored' : 'completed';
    const finalUrls = textUrls(payload.last_agent_message);
    return {
      turn: null,
      fact: turnFact(final, ended, final.lastAt, final.complete, lineEnd, finalUrls),
    };
  }
  if (entry.type === 'event_msg' && payload.type === 'turn_aborted')
    return { turn: null, fact: turnFact(turn, 'aborted', turn.lastAt, turn.complete, lineEnd) };
  if (entry.type === 'event_msg' && payload.type === 'item_completed') {
    const item = payload.item as { type?: unknown; client_id?: unknown } | undefined;
    const clientId = item?.type === 'UserMessage' ? item.client_id : undefined;
    return {
      turn:
        typeof clientId === 'string' && clientId
          ? { ...turn, inputs: [...turn.inputs, clientId] }
          : turn,
    };
  }
  if (entry.type !== 'response_item') return { turn };
  if (TOOL_OUTPUTS.has(String(payload.type))) return { turn: withUrls(turn, payload.output) };
  const input = codexUserInput(entry);
  return { turn: input ? { ...turn, inputs: [...turn.inputs, input.id] } : turn };
}

export async function readCodexTurnFacts(
  path: string,
  cursor?: string,
  limit = TURNS_PER_READ
): Promise<WorkTurnFact[]> {
  const handle = await open(path, 'r');
  const facts: WorkTurnFact[] = [];
  try {
    const chunk = Buffer.allocUnsafe(READ_BYTES);
    let lineStart = cursor ? (JSON.parse(cursor) as { seq: number }).seq : 0;
    let position = lineStart;
    let pending = Buffer.alloc(0);
    let turn: CodexOpenTurn | null = null;
    while (facts.length < limit) {
      const { bytesRead } = await handle.read(chunk, 0, READ_BYTES, position);
      if (!bytesRead) break;
      position += bytesRead;
      pending = Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
      let from = 0;
      for (
        let newline = pending.indexOf(10);
        newline >= 0 && facts.length < limit;
        newline = pending.indexOf(10, from)
      ) {
        const lineEnd = lineStart + newline + 1 - from;
        const line = pending.toString('utf8', from, newline);
        const folded: Folded = foldCodexTurnLine(turn, line, lineStart, lineEnd);
        turn = folded.turn;
        if (folded.fact) facts.push(folded.fact);
        from = newline + 1;
        lineStart = lineEnd;
      }
      pending = pending.subarray(from);
    }
    return facts;
  } finally {
    await handle.close();
  }
}
