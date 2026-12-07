import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { NeoConversationAskRepository } from '../../storage/repositories/neo-conversation-ask-repository.ts';
import { readNeoReviewActivity } from '../../storage/repositories/neo-answered-card-read.ts';
import type { SessionSchedule } from '../../storage/repositories/session-schedule-repository.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import type { ScheduleSource, SessionScheduler } from '../scheduler/session-schedules.ts';
import { admitMemoryWriter } from './memory-operations.ts';
import {
  buildNeoMemoryReview,
  isMemoryReviewHour,
  memoryReviewDate,
  type ReviewMemory,
} from './memory-review.ts';

export const MEMORY_REVIEW_SOURCE = 'memory_review';
const CHECK_EVERY_MS = 15 * 60_000;
const PAGE = 100;
const LABEL = 'Neo memory review';

type Cutoff = { lastRunAt: number | null; lastAskSequence: number };
type ReviewNote = Cutoff & { lastTryOn: string | null; pending: Cutoff | null };
const initial: ReviewNote = {
  lastRunAt: null,
  lastAskSequence: 0,
  lastTryOn: null,
  pending: null,
};

type ReviewScheduler = Pick<SessionScheduler, 'repo' | 'db'>;
function reviewNote(scheduler: ReviewScheduler, schedule: SessionSchedule): ReviewNote {
  const { note } = schedule;
  if (!note) return initial;
  const legacy = note.match(/^Neo memory review after ask (\d+)$/);
  if (!legacy) return JSON.parse(note) as ReviewNote;
  const lastRunAt = scheduler.repo.listRuns(schedule.id, 1, 'fired')[0]?.firedAt ?? null;
  return {
    ...initial,
    lastAskSequence: Number(legacy[1]),
    lastRunAt,
    lastTryOn: lastRunAt === null ? null : memoryReviewDate(new Date(lastRunAt)),
  };
}

export interface MemoryReviewDeps {
  scheduler: SessionScheduler;
  asks: NeoConversationAskRepository;
  conversationId(): string | null;
  memories(): Promise<ReviewMemory[]>;
  rules(): string[];
  isClosed(sessionId: string): boolean;
}

function asksAfter(deps: MemoryReviewDeps, conversation: string, cursor: number) {
  const all = [];
  for (let after = cursor; ; ) {
    const page = deps.asks.list(conversation, after, PAGE) ?? [];
    all.push(...page);
    if (page.length < PAGE) return all;
    after = page[page.length - 1].sequence;
  }
}

export function memoryReviewSource(deps: MemoryReviewDeps): ScheduleSource {
  return {
    kind: MEMORY_REVIEW_SOURCE,
    label: () => LABEL,
    facts: async (id) => {
      if (!isMemoryReviewHour(new Date(Date.now()))) return 'not_due';
      const conversation = deps.conversationId();
      if (!conversation) return 'not_due';
      const memories = await deps.memories();
      const schedule = deps.scheduler.repo.getBySource(MEMORY_REVIEW_SOURCE, id);
      if (!schedule) return null;
      const now = new Date(Date.now());
      const note = reviewNote(deps.scheduler, schedule);
      const review = buildNeoMemoryReview(
        asksAfter(deps, conversation, note.lastAskSequence),
        note.lastAskSequence,
        memories,
        deps
          .rules()
          .map((rule) => `- ${rule}`)
          .join('\n'),
        now,
        {
          ...note,
          ...readNeoReviewActivity(deps.scheduler.db, id, note.lastRunAt, now.getTime()),
        }
      );
      if (review === 'not_due') return review;
      const pending = { lastRunAt: now.getTime(), lastAskSequence: review.upTo };
      const next = { ...note, lastTryOn: memoryReviewDate(now), pending };
      return {
        digest: JSON.stringify([MEMORY_REVIEW_SOURCE, next]),
        summary: review.message,
        wakeUpdate: {
          previousNote: schedule.note,
          note: JSON.stringify(next),
          title: `${LABEL} after ask ${note.lastAskSequence}`,
        },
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
  const note = existing ? reviewNote(deps.scheduler, existing) : initial;
  if (existing) deps.scheduler.delete(existing);
  deps.scheduler.create(
    {
      target: { adapter: 'hyperneo', id: sessionId },
      sourceKind: MEMORY_REVIEW_SOURCE,
      sourceId: sessionId,
      note: JSON.stringify(note),
      cadence: { kind: 'every', everyMs: CHECK_EVERY_MS },
      nudgeEvery: 1,
      createdBySession: null,
    },
    now
  );
}

export function createMemoryReviewDoneOperation(deps: {
  scheduler: ReviewScheduler;
  defaultSessionId(): string | undefined;
}) {
  const resultSchema = z.discriminatedUnion('accepted', [
    z.object({ accepted: z.literal(true) }),
    z.object({
      accepted: z.literal(false),
      reason: z.enum(['memory_not_authorized', 'no_pending_review']),
    }),
  ]);
  const rejected = { accepted: false as const, reason: 'no_pending_review' as const };
  const done = (superpipe({})('memory.review.done') as PipelineAPI)
    .input(['caller'])
    .pipe(() => deps.defaultSessionId(), 'caller', 'session')
    .pipe(
      (caller: OperationCaller, session: string | undefined) =>
        'reason' in admitMemoryWriter(caller, !!session && caller.sessionId === session)
          ? { reason: { accepted: false as const, reason: 'memory_not_authorized' as const } }
          : { value: session },
      ['caller', 'session'],
      'result:session'
    )
    .pipe(
      (session: string | undefined) => {
        const schedule = session
          ? deps.scheduler.repo.getBySource(MEMORY_REVIEW_SOURCE, session)
          : null;
        if (!schedule) return rejected;
        const note = reviewNote(deps.scheduler, schedule);
        if (!note.pending) return rejected;
        const next = { ...note, ...note.pending, pending: null };
        return deps.scheduler.repo.replaceNote(schedule.id, schedule.note, JSON.stringify(next))
          ? { accepted: true as const }
          : rejected;
      },
      'session',
      'session'
    )
    .end('session') as (caller: OperationCaller) => z.infer<typeof resultSchema>;
  return defineOperation({
    name: 'memory.review.done',
    description:
      'Record completion of the pending nightly memory review. Call after finishing the review.',
    policy: { safetyClass: 'mutate', roles: ['neo'] },
    inputSchema: z.strictObject({}).default({}),
    resultSchema,
    execute: async (_input, caller) => done(caller),
  });
}
