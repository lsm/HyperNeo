export interface SessionTargetSession {
  kind: 'session';
  sessionId: string;
}

export type EnsureSessionOutcome =
  | { kind: 'resolved'; sessionId: string; created: boolean }
  | { kind: 'unresolved'; reason: string };
