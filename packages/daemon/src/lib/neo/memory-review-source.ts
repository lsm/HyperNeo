import type { NeoConversationAsk } from '@hyperneo/shared/types/neo-conversation-ask';
import type { NeoConversationAskRepository } from '../../storage/repositories/neo-conversation-ask-repository.ts';
import type { ScheduleSource, SessionScheduler } from '../scheduler/session-schedules.ts';
import { buildNeoMemoryReview, type ReviewMemory } from './memory-review.ts';

export const MEMORY_REVIEW_SOURCE = 'memory_review';
const CHECK_EVERY_MS = 15 * 60_000;
const PAGE = 100;
const LABEL = 'Neo memory review';
const note = (cursor: number) => `${LABEL} through ask ${cursor}`;
const cursorOf = (text: string | null) => Number(/(\d+)$/.exec(text ?? '')?.[1] ?? 0);

export interface MemoryReviewDeps {
  scheduler: SessionScheduler;
  asks: NeoConversationAskRepository;
  conversationId(): string | null;
  memories(): Promise<ReviewMemory[]>;
  rules(): string[];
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

/** The cursor is the last reviewed ask sequence, ending the schedule row's readable note. */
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
        commit: () => deps.scheduler.repo.setNote(schedule.id, note(review.upTo)),
      };
    },
    message: (_id, change) => change.summary,
  };
}

/** One review schedule per Neo session; a new one starts after the latest ask, not the backlog. */
export function ensureMemoryReview(
  deps: MemoryReviewDeps,
  sessionId: string | undefined,
  now = Date.now()
): void {
  if (!sessionId || deps.scheduler.repo.getBySource(MEMORY_REVIEW_SOURCE, sessionId)) return;
  const conversation = deps.conversationId();
  const latest = conversation ? deps.asks.list(conversation, 0, 1, Number.MAX_SAFE_INTEGER) : null;
  deps.scheduler.create(
    {
      target: { adapter: 'hyperneo', id: sessionId },
      sourceKind: MEMORY_REVIEW_SOURCE,
      sourceId: sessionId,
      note: note(latest?.[0]?.sequence ?? 0),
      cadence: { kind: 'every', everyMs: CHECK_EVERY_MS },
      nudgeEvery: 1,
      createdBySession: null,
    },
    now
  );
}
