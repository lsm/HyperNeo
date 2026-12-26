export type ConnectorOutcome =
  | { ok: true; data: unknown }
  | {
      ok: false;
      error: string;
      retryable?: boolean;
      retryAfterMs?: number;
      rateLimited?: boolean;
    };
