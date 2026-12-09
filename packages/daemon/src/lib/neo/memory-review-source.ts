import { join } from 'node:path';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { Database } from '../../storage/database.ts';
import {
  fileNightlyReview,
  readNightlyEvidence,
} from '../../storage/repositories/neo-nightly-review-worker.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import type { ScheduleSource, SessionScheduler } from '../scheduler/session-schedules.ts';
import type { SessionManager } from '../session/session-manager.ts';
import { sessionUnavailable } from '../session-resolution/session-lookup.ts';
import { sdkFallbackProviders } from '../agent/session-engine.ts';
import { Logger } from '../logger.ts';
import { getAvailableModels } from '../model-service.ts';
import { getProviderRegistry } from '../providers/registry.ts';
import { buildNeoMemoryReview, type ReviewMemory } from './memory-review.ts';
import { nightlyChildId } from './nightly-child.ts';
import {
  buildNightlyReport,
  nightlyReviewWindow,
  selectNightlyModel,
} from './nightly-review-builders.ts';

export const MEMORY_REVIEW_SOURCE = 'memory_review';
const CHECK_EVERY_MS = 15 * 60_000;
const LABEL = 'Neo nightly review';
const log = new Logger('neo-nightly-review');

type Selection = NonNullable<ReturnType<typeof selectNightlyModel>>;
type Window = ReturnType<typeof nightlyReviewWindow>;
type Attempt = { runId: string; window: Window; selection: Selection; retry?: boolean };
type Note = { completedOn?: string; attempt?: Attempt };
const readNote = (note: string | null): Note => (note?.startsWith('{') ? JSON.parse(note) : {});

export interface MemoryReviewDeps {
  scheduler: SessionScheduler;
  db: Database;
  sessions: SessionManager;
  memories(): Promise<ReviewMemory[]>;
  rules(): string[];
  notify(conversationId: string): void;
}

async function selectModel(db: Database, sessionId: string, now: number) {
  const config = db.getSession(sessionId)?.config;
  if (!config?.provider) return null;
  const providers = sdkFallbackProviders(getProviderRegistry().getAll(), (id) =>
    db.providers.getProviderByProviderId(id)
  );
  const facts = await Promise.all(
    providers.map(async (provider) => {
      try {
        const healthy = await provider.isAvailable();
        const usage = healthy ? await provider.getUsage?.() : undefined;
        return [provider.id, { healthy, usage }] as const;
      } catch {
        return [provider.id, { healthy: false, usage: undefined }] as const;
      }
    })
  );
  return selectNightlyModel(
    { model: config.model, provider: config.provider },
    getAvailableModels(),
    new Map(facts),
    now
  );
}

export function memoryReviewSource(deps: MemoryReviewDeps): ScheduleSource {
  const { scheduler, db, sessions } = deps;
  return {
    kind: MEMORY_REVIEW_SOURCE,
    alwaysFire: true,
    label: () => LABEL,
    facts: async (id) => {
      const schedule = scheduler.repo.getBySource(MEMORY_REVIEW_SOURCE, id);
      if (!schedule) return null;
      const now = new Date(Date.now());
      const window = nightlyReviewWindow(now);
      const note = readNote(schedule.note);
      if (note.completedOn === window.date) return 'not_due';
      const attempt = note.attempt;
      if (attempt?.window.date === window.date && attempt.retry) return 'not_due';
      if (attempt) {
        const child = db.getSession(nightlyChildId(id, attempt.runId));
        if (child && !sessionUnavailable(child.status)) return 'not_due';
      }
      if (now.getTime() < window.until) return 'not_due';
      const selection = await selectModel(db, id, now.getTime());
      if (!selection) return 'not_due';
      const conversation = id.slice(4);
      const { asks, activity } = await db.gateway.run(readNightlyEvidence, {
        root: id,
        conversation,
        ...window,
      });
      const brief = buildNeoMemoryReview(
        asks,
        await deps.memories(),
        deps
          .rules()
          .map((rule) => `- ${rule}`)
          .join('\n'),
        activity
      );
      const next = {
        completedOn: note.completedOn,
        attempt: {
          runId: crypto.randomUUID(),
          window,
          selection,
          retry: attempt?.window.date === window.date,
        },
      };
      return {
        digest: window.date,
        summary: [
          `Nightly review window: ${new Date(window.from).toISOString()} through ${new Date(window.until).toISOString()} (exclusive).`,
          'First review Neo work for this window. Use Neo todo and matter evidence to verify what was done, moved after being stuck, needs a card, is still stuck, or looks suspicious.',
          'Use the attention clone rules: move clear, independently verifiable work, respect existing decisions, and send a card when the human must decide. Look for false waits, invented check evidence and repeated removal and recreation. Cite recorded evidence and label uncertainty.',
          `Recorded attention conditions and current task states (verify before acting): ${JSON.stringify(activity.attention)}`,
          `Recorded operation refusals (investigate before classifying): ${JSON.stringify(activity.refusals)}`,
          brief,
        ].join('\n\n'),
        wakeUpdate: { previousNote: schedule.note, note: JSON.stringify(next), title: LABEL },
      };
    },
    message: (_id, change) => change.summary,
    deliver: async (schedule, _messageId, brief, _expiresAt, update) => {
      const { attempt } = readNote(update?.note ?? null);
      if (!attempt) throw new Error('Nightly review delivery has no bound run.');
      try {
        await sessions.nightlyReview.start({
          parentId: schedule.sourceId,
          runId: attempt.runId,
          brief,
          ...attempt.selection,
        });
      } catch (error) {
        log.warn('Nightly review did not launch', error);
        return 'unconfirmed';
      }
    },
  };
}

export function ensureMemoryReview(
  deps: MemoryReviewDeps,
  sessionId: string | undefined,
  now = Date.now()
): void {
  if (!sessionId) return;
  const session = deps.db.getSession(sessionId);
  if (!session || sessionUnavailable(session.status)) return;
  const existing = deps.scheduler.repo.getBySource(MEMORY_REVIEW_SOURCE, sessionId);
  if (existing && existing.status !== 'done') return;
  if (existing) deps.scheduler.delete(existing);
  deps.scheduler.create(
    {
      target: { adapter: 'hyperneo', id: sessionId },
      sourceKind: MEMORY_REVIEW_SOURCE,
      sourceId: sessionId,
      note: existing?.note ?? null,
      cadence: { kind: 'every', everyMs: CHECK_EVERY_MS },
      nudgeEvery: 1,
      createdBySession: null,
    },
    now
  );
}

const summary = z.string().trim().max(500).optional();
const Report = z.strictObject({
  summaries: z.strictObject({
    done: summary,
    moved: summary,
    couldNotMove: summary,
    stillStuck: summary,
    suspicious: summary,
  }),
  details: z.string().trim().max(65_536),
});
const Accepted = { accepted: true as const };
const Denied = { accepted: false as const, reason: 'no_pending_review' as const };
const Result = z.union([
  z.object({ accepted: z.literal(true) }),
  z.object({ accepted: z.literal(false), reason: z.literal('no_pending_review') }),
]);

export function createMemoryReviewDoneOperation({
  db,
  scheduler,
  notify,
  reportFolder,
}: Pick<MemoryReviewDeps, 'db' | 'scheduler' | 'notify'> & { reportFolder: string }) {
  const done = (superpipe({})('memory.review.done') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(
      (caller: OperationCaller) => {
        const parent = caller.sessionId;
        const child = caller.cloneSessionId;
        const schedule =
          caller.source === 'mcp' && parent && child
            ? scheduler.repo.getBySource(MEMORY_REVIEW_SOURCE, parent)
            : null;
        const attempt = readNote(schedule?.note ?? null).attempt;
        return parent &&
          schedule?.status === 'active' &&
          attempt &&
          child === nightlyChildId(parent, attempt.runId)
          ? { value: { schedule, attempt, conversation: parent.slice(4) } }
          : { reason: Denied };
      },
      'caller',
      'result:run'
    )
    .pipe(
      async (
        input: z.infer<typeof Report>,
        run: {
          schedule: NonNullable<ReturnType<SessionScheduler['repo']['get']>>;
          attempt: Attempt;
          conversation: string;
        }
      ) => {
        const { schedule, attempt, conversation } = run;
        const report = buildNightlyReport(
          conversation,
          attempt.window,
          attempt.selection,
          input.summaries,
          input.details
        );
        const filed = await db.gateway.run(fileNightlyReview, {
          scheduleId: schedule.id,
          previousNote: schedule.note,
          attempt,
          directory: join(reportFolder, conversation),
          report,
        });
        if (filed) notify(conversation);
        return filed ? Accepted : Denied;
      },
      ['input', 'run'],
      'receipt'
    )
    .endAsync('receipt') as (
    input: z.infer<typeof Report>,
    caller: OperationCaller
  ) => Promise<z.infer<typeof Result>>;
  return defineOperation({
    name: 'memory.review.done',
    description:
      'File the morning report from the dispatched nightly review session. Use one short summary per populated category and include the evidence in details.',
    policy: { safetyClass: 'mutate', roles: ['neo'] },
    inputSchema: Report,
    resultSchema: Result,
    execute: async (input, caller) => done(input, caller),
  });
}
