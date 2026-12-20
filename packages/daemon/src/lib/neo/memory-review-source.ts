import { join } from 'node:path';
import { NEO_DELIVERABLE_CHAR_LIMIT } from '@hyperneo/shared/types/neo-publication';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { Database } from '../../storage/database.ts';
import {
  fileNightlyReview,
  readNightlyEvidence,
} from '../../storage/repositories/neo-nightly-review-worker.ts';
import type { DesktopSweepReply } from '../desktop/close-ended.ts';
import { NIGHTLY_SWEEP_WAIT_MS, nightlySweep } from '../desktop/sweep-report.ts';
import { createMailboxEntry } from '../mailbox/entry.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import type { ScheduleSource, SessionScheduler } from '../scheduler/session-schedules.ts';
import type { SessionManager } from '../session/session-manager.ts';
import { sessionUnavailable } from '../session-resolution/session-lookup.ts';
import { sdkFallbackProviders } from '../agent/session-engine.ts';
import { Logger } from '../logger.ts';
import { getAvailableModels } from '../model-service.ts';
import { getProviderRegistry } from '../providers/registry.ts';
import {
  buildNeoMemoryReview,
  memoryReviewStart,
  renderReviewActivity,
  type ReviewMemory,
} from './memory-review.ts';
import { neoDerivedId } from './derived-id.ts';
import { nightlyChildId } from './nightly-child.ts';
import {
  admitNightlySummaries,
  buildNightlyReport,
  nightlyLines,
  nightlyReviewWindow,
  nightlyHandoffText,
  type ProviderFacts,
  selectNightlyModel,
} from './nightly-review-builders.ts';
import type { NeoLine, NeoPack } from './pack-contract.ts';
import { chooseLine } from './pack-selection.ts';
import { expectedReportLanguage } from './question-operations.ts';

export const MEMORY_REVIEW_SOURCE = 'memory_review';
const CHECK_EVERY_MS = 15 * 60_000;
const LABEL = 'Neo nightly review';
const NIGHTLY_REVIEW_KIND = 'nightly-review';
const log = new Logger('neo-nightly-review');

type Selection = NonNullable<ReturnType<typeof selectNightlyModel>>;
type ModelRef = Parameters<typeof selectNightlyModel>[0];
type Window = ReturnType<typeof nightlyReviewWindow>;
type Attempt = {
  runId: string;
  window: Window;
  selection: Selection;
  retry?: boolean;
  earlierFrom?: number;
};
type Note = { completedOn?: string; attempt?: Attempt };
const readNote = (note: string | null): Note => (note?.startsWith('{') ? JSON.parse(note) : {});

export interface MemoryReviewDeps {
  scheduler: SessionScheduler;
  db: Database;
  sessions: SessionManager;
  memories(): Promise<ReviewMemory[]>;
  rules(): string[];
  notify(conversationId: string): void;
  packs(): readonly NeoPack[];
  desktopSweep(): Promise<DesktopSweepReply>;
}

async function readProviderFacts(db: Database) {
  const providers = sdkFallbackProviders(getProviderRegistry().getAll(), (id) =>
    db.providers.getProviderByProviderId(id)
  );
  const facts = await Promise.all(
    providers.map(async (provider) => {
      try {
        const healthy = await provider.isAvailable();
        const usage = healthy ? await provider.getUsage?.().catch(() => undefined) : undefined;
        return [provider.id, { healthy, usage }] as const;
      } catch {
        return [provider.id, { healthy: false, usage: undefined }] as const;
      }
    })
  );
  return new Map(facts);
}

type Lines = ReturnType<typeof nightlyLines>;
const ranked = async (packs: readonly NeoPack[], kind: string, lines: readonly NeoLine[]) =>
  lines.length ? (await chooseLine(packs, kind, lines, {})).ranked.map(({ line }) => line) : [];

const selectModel = (superpipe({})('neo.nightly.model.select') as PipelineAPI)
  .input(['db', 'packs', 'sessionId', 'now', 'failed'])
  .pipe(
    (db: Database, sessionId: string) => {
      const config = db.getSession(sessionId)?.config;
      return config?.provider
        ? { value: { model: config.model, provider: config.provider } }
        : { reason: null };
    },
    ['db', 'sessionId'],
    'result:neo'
  )
  .pipe(readProviderFacts, 'db', 'facts')
  .pipe(
    (packs: readonly NeoPack[]) =>
      packs.find((pack) => pack.routeLines)?.routeLines?.(NIGHTLY_REVIEW_KIND, {}) ?? [],
    'packs',
    'route'
  )
  .pipe(
    (
      neo: ModelRef,
      facts: Map<string, ProviderFacts>,
      now: number,
      route: readonly NeoLine[],
      failed: ModelRef | undefined
    ) => nightlyLines(neo, getAvailableModels(), facts, now, route, failed),
    ['neo', 'facts', 'now', 'route', 'failed'],
    'lines'
  )
  .pipe(
    async (neo: ModelRef, packs: readonly NeoPack[], lines: Lines) =>
      selectNightlyModel(neo, {
        routed: await ranked(packs, NIGHTLY_REVIEW_KIND, lines.routed),
        general: await ranked(packs, 'general', lines.general),
        same: lines.same,
      }),
    ['neo', 'packs', 'lines'],
    'selection'
  )
  .endAsync('selection') as (
  db: Database,
  packs: readonly NeoPack[],
  sessionId: string,
  now: number,
  failed: ModelRef | undefined
) => Promise<Selection | null>;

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
      const failed = attempt?.window.date === window.date ? attempt.selection : undefined;
      const selection = await selectModel(db, deps.packs(), id, now.getTime(), failed);
      if (!selection) return 'not_due';
      const conversation = id.slice(4);
      const { asks, activity } = await db.gateway.run(readNightlyEvidence, {
        root: id,
        conversation,
        ...window,
      });
      const coveredThrough = note.completedOn
        ? memoryReviewStart(new Date(`${note.completedOn}T00:00:00Z`))
        : (attempt?.earlierFrom ?? attempt?.window.from ?? window.from);
      const earlier =
        coveredThrough < window.from
          ? await db.gateway.run(readNightlyEvidence, {
              root: id,
              conversation,
              from: coveredThrough,
              until: window.from,
            })
          : null;
      const brief = buildNeoMemoryReview(
        asks,
        await deps.memories(),
        deps
          .rules()
          .map((rule) => `- ${rule}`)
          .join('\n'),
        activity,
        expectedReportLanguage(db.getGlobalSettings().language)
      );
      const next = {
        completedOn: note.completedOn,
        attempt: {
          runId: crypto.randomUUID(),
          window,
          selection,
          retry: attempt?.window.date === window.date,
          earlierFrom: earlier ? coveredThrough : undefined,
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
          ...(earlier
            ? [
                `Unreviewed earlier activity: ${new Date(coveredThrough).toISOString()} through ${new Date(window.from).toISOString()} (exclusive).`,
                'Use this evidence for the backstop and memory. Earlier work that still cannot move, is still stuck or still looks suspicious belongs in those summary categories like work from the nightly review window, because only the summaries reach Neo for action. Record every other earlier finding in the full details.',
                renderReviewActivity(earlier.asks, earlier.activity, 'from missed windows'),
                `Recorded earlier operation refusals: ${JSON.stringify(earlier.activity.refusals)}`,
              ]
            : []),
          brief,
        ].join('\n\n'),
        wakeUpdate: { previousNote: schedule.note, note: JSON.stringify(next), title: LABEL },
      };
    },
    message: (_id, change) => change.summary,
    deliver: async (schedule, _messageId, brief, _expiresAt, update) => {
      const { attempt } = readNote(update?.note ?? null);
      if (!attempt) throw new Error('Nightly review delivery has no bound run.');
      const sweep = await nightlySweep(deps.desktopSweep, NIGHTLY_SWEEP_WAIT_MS);
      if (scheduler.repo.get(schedule.id)?.status !== 'active') return 'unconfirmed';
      try {
        await sessions.nightlyReview.start({
          parentId: schedule.sourceId,
          runId: attempt.runId,
          brief: `${brief}\n\n${sweep}\nInclude this line in the full details of the report.`,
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

const summary = z.string().trim().optional();
const Report = z.strictObject({
  summaries: z.strictObject({
    done: summary,
    moved: summary,
    couldNotMove: summary,
    stillStuck: summary,
    suspicious: summary,
  }),
  details: z
    .string()
    .trim()
    .max(NEO_DELIVERABLE_CHAR_LIMIT - 1000),
});
const Accepted = { accepted: true as const };
const Denied = { accepted: false as const, reason: 'no_pending_review' as const };
const Result = z.union([
  z.object({ accepted: z.literal(true) }),
  z.object({ accepted: z.literal(false), reason: z.literal('no_pending_review') }),
  z.object({
    accepted: z.literal(false),
    reason: z.literal('report_too_long'),
    detail: z.string(),
  }),
]);

export function createMemoryReviewDoneOperation({
  db,
  scheduler,
  notify,
  reportFolder,
}: Pick<MemoryReviewDeps, 'db' | 'scheduler' | 'notify'> & {
  reportFolder: string | (() => Promise<string>);
}) {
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
      (input: z.infer<typeof Report>, run: unknown) => {
        const admitted = admitNightlySummaries(input.summaries);
        return 'reason' in admitted ? admitted : { value: run };
      },
      ['input', 'run'],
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
          attempt,
          input.summaries,
          input.details,
          expectedReportLanguage(db.getGlobalSettings().language)
        );
        const directory = join(
          typeof reportFolder === 'function' ? await reportFolder() : reportFolder,
          conversation
        );
        const handoff = nightlyHandoffText(
          input.summaries,
          attempt.window.date,
          join(directory, report.filename)
        );
        const filed = await db.gateway.run(fileNightlyReview, {
          scheduleId: schedule.id,
          previousNote: schedule.note,
          attempt,
          directory,
          report,
          wake: handoff
            ? createMailboxEntry({
                to: { kind: 'session', sessionId: schedule.sourceId },
                origin: 'neo.nightly-review',
                messageUuid: neoDerivedId(
                  JSON.stringify(['neo.nightly.handoff', conversation, attempt.window.date])
                ),
                message: {
                  type: 'user',
                  parent_tool_use_id: null,
                  inputKind: 'system',
                  neoWakeEvent: true,
                  message: { role: 'user', content: handoff },
                },
              })
            : null,
        });
        if (filed) notify(conversation);
        return filed ? Accepted : Denied;
      },
      ['input', 'run'],
      'run'
    )
    .endAsync('run') as (
    input: z.infer<typeof Report>,
    caller: OperationCaller
  ) => Promise<z.infer<typeof Result>>;
  return defineOperation({
    name: 'memory.review.done',
    description:
      'File the morning report from the dispatched nightly review session. Give each populated category one or two plain sentences and put the evidence in details.',
    policy: { safetyClass: 'mutate', roles: ['neo'] },
    inputSchema: Report,
    resultSchema: Result,
    execute: async (input, caller) => done(input, caller),
  });
}
