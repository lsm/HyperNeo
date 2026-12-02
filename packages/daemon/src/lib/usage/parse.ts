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

/**
 * One line of a Claude CLI transcript (`projects/<key>/<session>.jsonl`).
 *
 * A call written as several lines (one per content block) yields the same call
 * each time; `callKey` folds them. A call without an Anthropic request id came
 * through a bridge whose upstream never reported cache, so its cache is `null`
 * even though the transcript stores 0.
 */
export function parseClaudeUsage(line: string): UsageEvent | null {
  const entry = parseLine(line);
  const sessionId = str(entry?.sessionId);
  const at = str(entry?.timestamp);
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

/** What a Codex rollout reader carries from one line to the next. */
export interface CodexParseState {
  sessionId?: string;
  model?: string;
  /** Cumulative total_tokens at the last call emitted. */
  checkpoint?: number;
  /** Context size of the last call, reported as a compaction's preTokens. */
  lastContextTokens?: number;
}

/**
 * One line of a Codex rollout (`$CODEX_HOME/sessions/.../rollout-*.jsonl`).
 *
 * Each `token_count` whose cumulative total moved is one call; Codex repeats
 * the event without a new call, so an unchanged total is skipped. Codex input
 * includes cached tokens. The state is never mutated; the caller threads it.
 */
export function parseCodexUsage(
  line: string,
  state: CodexParseState
): { state: CodexParseState; event: UsageEvent | null } {
  const entry = parseLine(line);
  const payload = record(entry?.payload);
  const at = str(entry?.timestamp);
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
  if (checkpoint === null || input === null) return none;
  if (state.checkpoint !== undefined && checkpoint <= state.checkpoint) return none;

  const cacheRead = num(last.cached_input_tokens);
  return {
    state: { ...state, checkpoint, lastContextTokens: input },
    event: {
      kind: 'call',
      call: {
        sessionId,
        ref: { checkpoint },
        at,
        model: state.model ?? null,
        uncachedInput: input - (cacheRead ?? 0),
        cacheWrite: num(last.cache_write_input_tokens),
        cacheRead,
        output: num(last.output_tokens) ?? 0,
        reasoning: num(last.reasoning_output_tokens),
        contextTokens: input,
      },
    },
  };
}
