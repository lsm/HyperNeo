import type { NeoConversationAsk } from '@hyperneo/shared/types/neo-conversation-ask';
import type { NeoConversationAskRepository } from '../../storage/repositories/neo-conversation-ask-repository.ts';
import type { ScheduleSource, SessionScheduler } from '../scheduler/session-schedules.ts';
import { buildNeoMemoryReview, type ReviewMemory } from './memory-review.ts';

export const MEMORY_REVIEW_SOURCE = 'memory_review';
const CHECK_EVERY_MS = 15 * 60_000;
const PAGE = 100;
const LABEL = 'Neo memory review';
const note = (cursor: number) => `${LABEL} after ask ${cursor}`;
const cursorOf = (text: string | null) => Number((text ?? '').match(/(\d+)$/)?.[1] ?? 0);

export interface MemoryReviewDeps {
  scheduler: SessionScheduler;
  asks: NeoConversationAskRepository;
  conversationId(): string | null;
  memories(): Promise<ReviewMemory[]>;
  rules(): string[];
  isClosed(sessionId: string): boolean;
}

function asksAfter(deps: MemoryReviewDeps, conversation: string, cursor: number) {
  const all: NeoConversationAsk[] = [];
  for (let after = cursor; ; ) {
    const page = deps.asks.list(conversation, after, PAGE) ?? [];
    all.push(...page);
    if (page.length < PAGE) return all;
    after = page[page.length - 1].sequence;
  }
}

export function memoryReviewSource(deps: MemoryReviewDeps): ScheduleSource {
  const row = (id: string) => deps.scheduler.repo.getBySource(MEMORY_REVIEW_SOURCE, id);
  return {
    kind: MEMORY_REVIEW_SOURCE,
    label: () => LABEL,
    facts: async (id) => {
      const schedule = row(id);
      if (!schedule) return null;
      const conversation = deps.conversationId();
      if (!conversation) return 'not_due';
      const cursor = cursorOf(schedule.note);
      const review = buildNeoMemoryReview(
        asksAfter(deps, conversation, cursor),
        cursor,
        await deps.memories(),
        deps
          .rules()
          .map((rule) => `- ${rule}`)
          .join('\n'),
        new Date()
      );
      if (review === 'not_due') return 'not_due';
      return {
        digest: `${MEMORY_REVIEW_SOURCE}:${review.upTo}`,
        summary: review.message,
        note: note(review.upTo),
      };
    },
    message: (_id, change) => change.summary,
  };
}

export function ensureMemoryReview(
  deps: MemoryReviewDeps,
  sessionId: string | undefined,
  now = Date.now()
): void {
  if (!sessionId || deps.isClosed(sessionId)) return;
  const existing = deps.scheduler.repo.getBySource(MEMORY_REVIEW_SOURCE, sessionId);
  if (existing && existing.status !== 'done') return;
  if (existing) deps.scheduler.delete(existing);
  const conversation = deps.conversationId();
  const latest = conversation ? deps.asks.list(conversation, 0, 1, Number.MAX_SAFE_INTEGER) : null;
  deps.scheduler.create(
    {
      target: { adapter: 'hyperneo', id: sessionId },
      sourceKind: MEMORY_REVIEW_SOURCE,
      sourceId: sessionId,
      note: existing?.note ?? note(latest?.[0]?.sequence ?? 0),
      cadence: { kind: 'every', everyMs: CHECK_EVERY_MS },
      nudgeEvery: 1,
      createdBySession: null,
    },
    now
  );
}
