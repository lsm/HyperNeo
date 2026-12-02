export interface UsageCall {
  sessionId: string;
  ref: { messageId: string; requestId: string | null } | { checkpoint: number; resets: number };
  at: string;
  model: string | null;
  uncachedInput: number;
  cacheWrite: number | null;
  cacheRead: number | null;
  output: number;
  reasoning: number | null;
  contextTokens: number;
}

export interface UsageCompaction {
  sessionId: string;
  at: string;
  trigger: string | null;
  preTokens: number | null;
}

export type UsageEvent =
  | { kind: 'call'; call: UsageCall }
  | { kind: 'compaction'; compaction: UsageCompaction };

export type UsageSourceId = 'claude' | 'codex';

export function callKey(source: UsageSourceId, call: Pick<UsageCall, 'sessionId' | 'ref'>): string {
  const ref = call.ref;
  const parts = 'checkpoint' in ref ? [ref.checkpoint, ref.resets] : [ref.messageId, ref.requestId];
  return JSON.stringify([source, call.sessionId, ...parts]);
}
