export interface TimedOutRequest {
  method: string;
  elapsedMs: number;
  answered: boolean;
}

interface Observed {
  type?: string;
  id?: string;
  requestId?: string;
  method?: string;
}

interface Pending {
  method: string;
  startedAt: number;
  reported: boolean;
}

export class RequestTimeoutTracker {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly timeoutMs: number) {}

  observe(message: Observed, direction: 'in' | 'out', at: number): TimedOutRequest | undefined {
    if (direction === 'in' && message.type === 'REQ' && message.id) {
      this.pending.set(message.id, {
        method: message.method ?? '',
        startedAt: at,
        reported: false,
      });
      return undefined;
    }
    if (direction !== 'out' || message.type !== 'RSP' || !message.requestId) return undefined;
    const entry = this.pending.get(message.requestId);
    if (!entry) return undefined;
    this.pending.delete(message.requestId);
    const elapsedMs = at - entry.startedAt;
    return entry.reported || elapsedMs < this.timeoutMs
      ? undefined
      : { method: entry.method, elapsedMs, answered: true };
  }

  sweep(at: number): TimedOutRequest[] {
    const overdue: TimedOutRequest[] = [];
    for (const [id, entry] of this.pending) {
      if (entry.reported && at - entry.startedAt >= this.timeoutMs * 10) this.pending.delete(id);
      const elapsedMs = at - entry.startedAt;
      if (entry.reported || elapsedMs < this.timeoutMs) continue;
      entry.reported = true;
      overdue.push({ method: entry.method, elapsedMs, answered: false });
    }
    return overdue;
  }
}
