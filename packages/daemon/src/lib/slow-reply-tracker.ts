export interface SlowReply {
  requestId: string;
  method: string;
  elapsedMs: number;
  answered: boolean;
}

interface Observed {
  type?: string;
  id?: string;
  requestId?: string;
  method?: string;
  data?: unknown;
}

interface Pending {
  method: string;
  startedAt: number;
  reported: boolean;
}

export function requestName(message: Pick<Observed, 'method' | 'data'>): string {
  const operation = (message.data as { name?: unknown } | null | undefined)?.name;
  return message.method === 'operation.invoke' && typeof operation === 'string'
    ? `operation.invoke:${operation}`
    : (message.method ?? '');
}

export class SlowReplyTracker {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly thresholdMs: number) {}

  observe(message: Observed, direction: 'in' | 'out', at: number): SlowReply | undefined {
    if (direction === 'in' && message.type === 'REQ' && message.id) {
      this.pending.set(message.id, {
        method: requestName(message),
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
    return elapsedMs < this.thresholdMs
      ? undefined
      : { requestId: message.requestId, method: entry.method, elapsedMs, answered: true };
  }

  sweep(at: number): SlowReply[] {
    const overdue: SlowReply[] = [];
    for (const [requestId, entry] of this.pending) {
      const elapsedMs = at - entry.startedAt;
      if (entry.reported && elapsedMs >= this.thresholdMs * 10) this.pending.delete(requestId);
      if (entry.reported || elapsedMs < this.thresholdMs) continue;
      entry.reported = true;
      overdue.push({ requestId, method: entry.method, elapsedMs, answered: false });
    }
    return overdue;
  }
}
