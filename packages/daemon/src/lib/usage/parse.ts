import type { UsageEvent } from './calls.ts';

type Json = Record<string, unknown>;

function parseLine(line: string): Json | null {
  try {
    const value = JSON.parse(line) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null;
  } catch {
    return null;
  }
}

const record = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;
const str = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
const time = (value: unknown): string | null => {
  const text = str(value);
  return text && Number.isFinite(Date.parse(text)) ? text : null;
};

export function parseClaudeUsage(line: string): UsageEvent | null {
  const entry = parseLine(line);
  const sessionId = str(entry?.sessionId);
  const at = time(entry?.timestamp);
  if (!entry || !sessionId || !at) return null;

  if (entry.type === 'system' && entry.subtype === 'compact_boundary') {
    const meta = record(entry.compactMetadata);
    return {
      kind: 'compaction',
      compaction: { sessionId, at, trigger: str(meta.trigger), preTokens: num(meta.preTokens) },
    };
  }

  if (entry.type !== 'assistant') return null;
  const message = record(entry.message);
  const usage = record(message.usage);
  const messageId = str(message.id);
  const model = str(message.model);
  const input = num(usage.input_tokens);
  if (!messageId || model === '<synthetic>' || input === null) return null;

  const requestId = str(entry.requestId);
  const cacheWrite = requestId ? (num(usage.cache_creation_input_tokens) ?? 0) : null;
  const cacheRead = requestId ? (num(usage.cache_read_input_tokens) ?? 0) : null;
  return {
    kind: 'call',
    call: {
      sessionId,
      ref: { messageId, requestId },
      at,
      model,
      uncachedInput: input,
      cacheWrite,
      cacheRead,
      output: num(usage.output_tokens) ?? 0,
      reasoning: num(record(usage.output_tokens_details).thinking_tokens),
      contextTokens: input + (cacheWrite ?? 0) + (cacheRead ?? 0),
    },
  };
}

export interface CodexParseState {
  sessionId?: string;
  model?: string;
  checkpoint?: number;
  resets?: number;
  lastContextTokens?: number;
}

export function parseCodexUsage(
  line: string,
  state: CodexParseState
): { state: CodexParseState; event: UsageEvent | null } {
  const entry = parseLine(line);
  const payload = record(entry?.payload);
  const at = time(entry?.timestamp);
  const none = { state, event: null };

  if (entry?.type === 'session_meta') {
    const sessionId = str(payload.id);
    return sessionId ? { state: { sessionId }, event: null } : none;
  }
  if (entry?.type === 'turn_context') {
    const model = str(payload.model);
    return model ? { state: { ...state, model }, event: null } : none;
  }
  if (!state.sessionId || !at) return none;
  const sessionId = state.sessionId;

  if (entry?.type === 'compacted') {
    return {
      state,
      event: {
        kind: 'compaction',
        compaction: { sessionId, at, trigger: null, preTokens: state.lastContextTokens ?? null },
      },
    };
  }

  if (entry?.type !== 'event_msg' || payload.type !== 'token_count') return none;
  const info = record(payload.info);
  const checkpoint = num(record(info.total_token_usage).total_tokens);
  const last = record(info.last_token_usage);
  const input = num(last.input_tokens);
  if (checkpoint === null || input === null || checkpoint === state.checkpoint) return none;
  const output = num(last.output_tokens) ?? 0;
  const reset =
    state.checkpoint !== undefined && (checkpoint < state.checkpoint || (!input && !output));
  const resets = (state.resets ?? 0) + (reset ? 1 : 0);
  if (!input && !output) return { state: { ...state, checkpoint, resets }, event: null };

  const cacheRead = num(last.cached_input_tokens);
  const cacheWrite = num(last.cache_write_input_tokens);
  return {
    state: { ...state, checkpoint, resets, lastContextTokens: input },
    event: {
      kind: 'call',
      call: {
        sessionId,
        ref: { checkpoint, resets },
        at,
        model: state.model ?? null,
        uncachedInput: Math.max(0, input - (cacheRead ?? 0) - (cacheWrite ?? 0)),
        cacheWrite,
        cacheRead,
        output,
        reasoning: num(last.reasoning_output_tokens),
        contextTokens: input,
      },
    },
  };
}
