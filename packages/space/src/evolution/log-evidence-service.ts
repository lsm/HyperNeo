import type { StructuredLogEvent, StructuredLogLevel } from '@hyperneo/shared';
import { isSqliteBusyError } from '../../../daemon/src/storage/busy-retry.ts';
import type {
  DrainItem,
  EvolutionLogEvidenceServiceDeps,
  LogEvidenceSubscription,
  LogEvidenceWrites,
} from './log-evidence-types.ts';
import { fingerprintLogEvent, matchesSubscription } from './log-event-classification.ts';
import { findExistingEvidence, writeMatchedEvidence } from './log-evidence-writer.ts';

export type {
  EvolutionLogEvidenceServiceDeps,
  LogEvidenceSubscription,
} from './log-evidence-types.ts';

export const PRODUCT_EVOLUTION_SCOPE_ID = 'f4ace1c5-f1b5-4fa7-88b4-6717ab70cfe0';

const DEFAULT_SUBSCRIPTION_REFRESH_MS = 30 * 1000;
const DEFAULT_MAX_BUFFERED_EVENTS = 500;
const DEFAULT_FLUSH_DELAY_MS = 1000;
const BUSY_RETRY_BASE_MS = 1000;
const MAX_BUSY_RETRY_MS = 30 * 1000;
const FLUSH_BUSY_ATTEMPTS = 3;
const DEFAULT_CAPTURE_LEVELS: ReadonlySet<StructuredLogLevel> = new Set(['warn', 'error', 'fatal']);

export class EvolutionLogEvidenceService {
  private buffer: StructuredLogEvent[] = [];
  private cachedDefaultSubscriptions: LogEvidenceSubscription[] = [];
  private nextSubscriptionRefreshAt = 0;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  private drainPromise: Promise<void> | null = null;
  private drainItem: DrainItem | null = null;
  private retryDelayMs: number | null = null;
  private busyRetryCount = 0;

  constructor(private deps: EvolutionLogEvidenceServiceDeps) {}

  capture(event: StructuredLogEvent): void {
    if (this.deps.subscriptions) {
      if (!this.deps.subscriptions.some((s) => matchesSubscription(s, event))) return;
    } else if (!DEFAULT_CAPTURE_LEVELS.has(event.level)) {
      return;
    }
    this.buffer.push(event);
    this.scheduleDrain();
    const max = this.deps.maxBufferedEvents ?? DEFAULT_MAX_BUFFERED_EVENTS;
    if (this.buffer.length > max) this.buffer.splice(0, this.buffer.length - max);
  }

  scheduleDrain(): void {
    if (this.drainTimer !== null || this.drainPromise !== null) return;
    const delay = this.retryDelayMs ?? this.deps.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS;
    this.retryDelayMs = null;
    const timer = setTimeout(() => {
      this.drainTimer = null;
      void this.flushAsync();
    }, delay);
    timer.unref?.();
    this.drainTimer = timer;
  }

  flushAsync(): Promise<void> {
    this.cancelScheduledDrain();
    this.drainPromise ??= this.drainBuffer()
      .catch(() => {})
      .finally(() => {
        this.drainPromise = null;
        if (this.buffer.length > 0 || this.drainItem !== null) this.scheduleDrain();
      });
    return this.drainPromise;
  }

  async flush(): Promise<void> {
    this.busyRetryCount = 0;
    do {
      await this.flushAsync();
    } while (
      this.busyRetryCount < FLUSH_BUSY_ATTEMPTS &&
      (this.buffer.length > 0 || this.drainItem !== null)
    );
  }

  private async drainBuffer(): Promise<void> {
    const budget = this.deps.maxBufferedEvents ?? DEFAULT_MAX_BUFFERED_EVENTS;
    let writes = 0;
    while (true) {
      if (this.drainItem === null) {
        if (this.buffer.length === 0) break;
        let subscriptions: LogEvidenceSubscription[];
        try {
          subscriptions = await this.getSubscriptions();
        } catch (error) {
          if (isSqliteBusyError(error)) return this.backOff();
          this.buffer.shift();
          await yieldToEventLoop();
          continue;
        }
        const event = this.buffer.shift();
        if (event === undefined) break;
        subscriptions = subscriptions.filter((candidate) => matchesSubscription(candidate, event));
        if (subscriptions.length === 0) {
          await yieldToEventLoop();
          continue;
        }
        this.drainItem = { event, subscriptions, offset: 0 };
      }
      const item = this.drainItem;
      while (item.offset < item.subscriptions.length) {
        if (writes >= budget) {
          await yieldToEventLoop();
          return;
        }
        try {
          await this.writeEvidence(item.event, item.subscriptions[item.offset]);
          writes += 1;
        } catch (error) {
          if (!isSqliteBusyError(error)) {
            item.offset += 1;
            continue;
          }
          return this.backOff();
        }
        item.offset += 1;
        this.busyRetryCount = 0;
        await yieldToEventLoop();
      }
      this.drainItem = null;
      await yieldToEventLoop();
    }
  }

  private backOff(): void {
    this.busyRetryCount += 1;
    this.retryDelayMs = Math.min(
      BUSY_RETRY_BASE_MS * 2 ** (this.busyRetryCount - 1),
      MAX_BUSY_RETRY_MS
    );
  }

  private get writes(): LogEvidenceWrites {
    return this.deps.writes ?? this.deps.evolutionRepo;
  }

  private cancelScheduledDrain(): void {
    if (this.drainTimer === null) return;
    clearTimeout(this.drainTimer);
    this.drainTimer = null;
  }

  private async writeEvidence(
    event: StructuredLogEvent,
    subscription: LogEvidenceSubscription
  ): Promise<void> {
    const fingerprint = fingerprintLogEvent(event);
    const scope = this.deps.evolutionRepo.getScope(subscription.scopeId);
    await yieldToEventLoop();
    if (!scope) return;
    const existing = findExistingEvidence(
      this.deps.evolutionRepo,
      subscription.scopeId,
      `log:${fingerprint}`,
      fingerprint
    );
    await yieldToEventLoop();
    await writeMatchedEvidence(
      this.writes,
      this.deps.dedupeWindowMs,
      event,
      subscription.scopeId,
      fingerprint,
      existing
    );
  }

  private async getSubscriptions(): Promise<LogEvidenceSubscription[]> {
    if (this.deps.subscriptions) return this.deps.subscriptions;
    const now = Date.now();
    if (now >= this.nextSubscriptionRefreshAt) {
      const scopeIds = await this.resolveDefaultProductScopes();
      this.cachedDefaultSubscriptions = scopeIds.map((scopeId) => ({
        scopeId,
        levels: ['warn', 'error', 'fatal'] as StructuredLogLevel[],
      }));
      this.nextSubscriptionRefreshAt =
        now + (this.deps.subscriptionRefreshMs ?? DEFAULT_SUBSCRIPTION_REFRESH_MS);
    }
    return this.cachedDefaultSubscriptions;
  }

  private async resolveDefaultProductScopes(): Promise<string[]> {
    const fixedScope = this.deps.evolutionRepo.getScope(PRODUCT_EVOLUTION_SCOPE_ID);
    if (fixedScope) return [fixedScope.id];
    const scopeIds: string[] = [];
    for (const space of this.deps.spaceRepo?.listSpaces(false) ?? []) {
      if (typeof space.id !== 'string') continue;
      const scopeId = await this.findOrCreateProductScope(space.id);
      if (scopeId !== null) scopeIds.push(scopeId);
    }
    return scopeIds;
  }

  private async findOrCreateProductScope(spaceId: string): Promise<string | null> {
    const existing = this.deps.evolutionRepo
      .listScopes({ spaceId })
      .find((scope) => scope.policy.logEvidenceProductScope === true);
    if (existing) return existing.id;
    try {
      const created = await this.writes.createScope({
        spaceId,
        kind: 'project',
        name: 'HyperNeo product runtime evidence',
        objective:
          'Capture daemon runtime warnings, errors, and crashes for product Evolution evidence.',
        policy: { logEvidenceProductScope: true },
      });
      return created.id;
    } catch (error) {
      if (isSqliteBusyError(error)) throw error;
      return null;
    }
  }
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
