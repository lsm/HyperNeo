/**
 * One model call as the runtime that sent it recorded it. Token fields a
 * provider does not report are `null`, never 0.
 */
export interface UsageCall {
  /** Claude transcript session id, or Codex rollout id. */
  sessionId: string;
  /** What identifies the call inside its session. */
  ref: { messageId: string; requestId: string | null } | { checkpoint: number };
  /** ISO time the call was recorded. */
  at: string;
  model: string | null;
  uncachedInput: number;
  cacheWrite: number | null;
  cacheRead: number | null;
  output: number;
  reasoning: number | null;
  /** Tokens the model saw as context for this call. */
  contextTokens: number;
}

export interface UsageCompaction {
  sessionId: string;
  at: string;
  /** `auto` or `manual` when the runtime says; Codex does not. */
  trigger: string | null;
  /** Context size just before compaction, when known. */
  preTokens: number | null;
}

export type UsageEvent =
  | { kind: 'call'; call: UsageCall }
  | { kind: 'compaction'; compaction: UsageCompaction };

/** A usage source is one store; several drivers can share it. */
export type UsageSourceId = 'claude' | 'codex';

/**
 * The dedupe key: source + session + call. Claude calls are keyed by message id
 * and request id; Codex calls by their rollout's cumulative token checkpoint.
 */
export function callKey(source: UsageSourceId, call: Pick<UsageCall, 'sessionId' | 'ref'>): string {
  const ref = call.ref;
  const parts = 'checkpoint' in ref ? [ref.checkpoint] : [ref.messageId, ref.requestId];
  return JSON.stringify([source, call.sessionId, ...parts]);
}
