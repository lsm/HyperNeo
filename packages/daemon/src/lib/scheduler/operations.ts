import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { generateUUID } from '@hyperneo/shared';
import type { SessionScheduleListResult } from '@hyperneo/shared/types/session-schedule';
import superpipe, { type PipelineAPI, type SuperPipeFactory } from 'superpipe';
import { z } from 'zod';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import { sessionScheduleCreateWrites } from '../../storage/repositories/session-schedule-create-write.ts';
import { sessionScheduleProgressReads } from '../../storage/repositories/session-schedule-progress-worker.ts';
import type {
  SessionSchedule,
  SessionScheduleRun,
  SessionScheduleRepository,
} from '../../storage/repositories/session-schedule-repository.ts';
import { sessionScheduleRunWrites } from '../../storage/repositories/session-schedule-run-write.ts';
import { workStartedSessionReads } from '../../storage/repositories/work-started-sessions-worker.ts';
import { WorkRefSchema } from '../drivers/types.ts';
import { isLocalUser } from '../operations/caller.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import {
  afterSettledPeriod,
  nextScheduleRun,
  ownerOnlySchedule,
} from './session-schedule-cadence.ts';
import { requireValidCadence, type SessionScheduler } from './session-schedules.ts';

type Rejection = { ok: false; reason: string };
type Gate<T> = { value: T } | { reason: Rejection };

const BUSY = { ok: false as const, reason: 'busy: the schedule is firing; try again.' };

const fail = (reason: string): { reason: Rejection } => ({ reason: { ok: false, reason } });

export const SessionScheduleCadenceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('every'), everyMs: z.number().int().positive() }),
  z.object({
    kind: z.literal('cron'),
    cron: z.string().min(1),
    timezone: z.string().default('UTC'),
  }),
]);
const Create = z.object({
  target: WorkRefSchema,
  cadence: z.discriminatedUnion('kind', [
    ...SessionScheduleCadenceSchema.options,
    z.object({ kind: z.literal('once'), at: z.number().int().describe('Epoch milliseconds') }),
  ]),
  note: z.string().trim().min(1).max(2000),
  nudgeEvery: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(1)
    .describe('Legacy compatibility only; never forces a turn when facts are unchanged.'),
});
const ReminderDraft = Create.pick({ note: true, cadence: true })
  .extend({
    edit: z
      .object({
        scheduleId: z.string().min(1),
        updatedAt: z.number().int(),
        pendingJobId: z.string().min(1),
      })
      .strict()
      .optional(),
    owner: z
      .string()
      .regex(/^neo:[^:\s]+$/)
      .meta({ examples: ['neo:example'] }),
    timezone: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .meta({ examples: ['America/New_York'] }),
  })
  .strict();
const PreviewFields = ReminderDraft.extend({
  title: z.string(),
  action: z.literal('direct_reminder'),
  executor: z.literal('daemon'),
  evidence: z.literal('notification_recorded'),
  reporting: z.literal('conversation'),
  requestId: z.string(),
  previewAt: z.number(),
  dates: z.array(z.number()).min(1).max(2),
});

const ReminderPreview = PreviewFields.extend({ proof: z.string().regex(/^[a-f0-9]{64}$/) });
const previewKey = randomBytes(32);
const previewMac = (fields: z.infer<typeof PreviewFields>) =>
  createHmac('sha256', previewKey)
    .update(JSON.stringify(PreviewFields.parse(fields)))
    .digest();

const JournalDraft = ReminderDraft.pick({ owner: true, timezone: true }).extend({
  operation: z.literal('goal.journal.list'),
  goalId: z.uuid(),
  cadence: SessionScheduleCadenceSchema,
});
const JournalFields = JournalDraft.extend({
  title: z.string(),
  requestId: z.uuid(),
  previewAt: z.number().int(),
  dates: z.array(z.number().int()).length(2),
  executor: z.literal('daemon'),
  action: z.literal('goal_journal_check'),
  evidence: z.literal('journal_cursor'),
  reporting: z.literal('scheduled'),
});
const JournalPreview = JournalFields.extend({ proof: ReminderPreview.shape.proof });
const JournalSave = z.strictObject({
  preview: JournalPreview,
  confirmRecurring: z.boolean().optional(),
});
const journalMac = (fields: z.infer<typeof JournalFields>) =>
  createHmac('sha256', previewKey)
    .update(JSON.stringify(JournalFields.parse(fields)))
    .digest();

const SaveReminder = z
  .object({
    preview: ReminderPreview.extend({
      requestId: z.string().uuid(),
      previewAt: z.number().int().positive(),
    }),
    confirmRecurring: z.boolean().optional(),
  })
  .strict();

type Previous = ReturnType<SessionScheduleRepository['editable']>;
function previewTimes(
  { cadence, timezone }: z.infer<typeof ReminderDraft>,
  now: number,
  previous: Previous = null
) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
  } catch {
    return fail('invalid_timezone: use an IANA time zone such as America/New_York.');
  }
  if (cadence.kind === 'cron' && cadence.timezone !== timezone)
    return fail('timezone_mismatch: cadence.timezone must match timezone.');
  if (cadence.kind === 'cron' && cadence.cron.trim().split(/\s+/).length !== 5)
    return fail('invalid_cadence: a reminder cron must have exactly five fields.');
  const valid = requireValidCadence(cadence, now);
  if ('reason' in valid) return fail(valid.reason);
  const dates: number[] = [];
  if (previous && previous.next <= now) return fail('refresh_reminder');
  let after =
    previous &&
    cadence.kind === 'every' &&
    previous.cadence.kind === 'every' &&
    cadence.everyMs === previous.cadence.everyMs
      ? previous.next - cadence.everyMs
      : now;
  after = afterSettledPeriod(cadence, after, previous?.settled);
  for (let i = 0; i < (cadence.kind === 'once' ? 1 : 2); i++) {
    const next = nextScheduleRun(cadence, after, 'direct_reminder');
    if (next === null || next <= after || !Number.isFinite(new Date(next).getTime()))
      return fail('invalid_cadence: choose upcoming times within the supported date range.');
    dates.push(next);
    after = next;
  }
  return { value: { previewAt: now, dates } };
}

const SelfCreate = Create.pick({ cadence: true, note: true });
const List = z.object({ target: WorkRefSchema.optional(), scope: z.literal('owner').optional() });
const ById = z.object({ scheduleId: z.string().min(1) });
const EndReminder = ById.extend({
  updatedAt: z.number().int(),
  pendingJobId: z.string().nullable(),
});
const RunReminder = EndReminder.extend({
  pendingJobId: z.string().min(1),
  confirmPeriodAt: z.number().int().optional(),
}).strict();
const Resume = ById.extend({ confirmOverdueAt: z.number().int().optional() });
const Runs = ById.extend({ limit: z.number().int().min(1).max(500).default(100) });

const ScheduleShape = z.object({ id: z.string(), status: z.string() }).passthrough();
const ScheduleResult = z.union([
  z.object({ ok: z.literal(false), reason: z.string() }),
  z.object({ ok: z.literal(true), schedule: ScheduleShape }),
]);
const ResumeResult = z.union([
  ScheduleResult.options[0].extend({ overdueAt: z.number().optional() }),
  ScheduleResult.options[1],
]);
const ListFailure = z.object({ ok: z.literal(false), reason: z.string() });
const RunReminderResult = z.union([
  ListFailure,
  z.object({ ok: z.literal(true), recorded: z.boolean(), periodAt: z.number().int() }),
]);
const SavedReminder = z.union([
  ListFailure,
  z.object({ ok: z.literal(true), created: z.boolean(), schedule: ScheduleShape }),
]);
const Listed = z.object({
  ok: z.literal(true),
  schedules: z.array(ScheduleShape.extend({ sourceLabel: z.string().nullable() })),
});
const SelfListResult = z.union([ListFailure, Listed]);
const ListResult = z.union([ListFailure, Listed.extend({ scope: z.literal('owner').optional() })]);

const RunsResult = z.union([
  z.object({ ok: z.literal(false), reason: z.string() }),
  z.object({
    ok: z.literal(true),
    runs: z.array(
      z.object({
        periodAt: z.number().optional(),
        missed: z.object({ count: z.number().int().positive(), atLeast: z.boolean() }).optional(),
        dueAt: z.number().nullable(),
        firedAt: z.number(),
        outcome: z.string(),
        skipReason: z.string().nullable(),
        messageId: z.string().nullable(),
      })
    ),
  }),
]);

function reminderTitle(note: string) {
  return Array.from(note.trim().split(/[\r\n]/, 1)[0])
    .slice(0, 60)
    .join('');
}

export function admitScheduleCaller(caller: OperationCaller): Gate<OperationCaller> {
  return isLocalUser(caller) || caller.role === 'neo'
    ? { value: caller }
    : fail('This action belongs to Neo or the user.');
}

function canReadOwner(caller: OperationCaller, owner: string): boolean {
  return isLocalUser(caller) || (caller.sessionId === owner && !caller.cloneSessionId);
}

type ScheduleAccess = { reminder: boolean; owner?: string; current?: string };

function canAccessSchedule(caller: OperationCaller, { reminder, owner, current }: ScheduleAccess) {
  return owner
    ? owner === current && canReadOwner(caller, owner)
    : !reminder || isLocalUser(caller);
}

export function requireSelfWakeCadence(
  cadence: SessionSchedule['cadence']
): Gate<SessionSchedule['cadence']> {
  const valid = requireValidCadence(cadence);
  if ('reason' in valid) return fail(valid.reason);
  return cadence.kind !== 'cron' || cadence.cron.trim().split(/\s+/).length === 5
    ? valid
    : fail('invalid_cadence: a self-wake cron has exactly five fields, at most once a minute.');
}

const CODEX_DESKTOP_SENDER = 'codex-desktop:';

export function selfWakeTarget(sessionId: string): SessionSchedule['target'] {
  return sessionId.startsWith(CODEX_DESKTOP_SENDER) &&
    sessionId.length > CODEX_DESKTOP_SENDER.length
    ? { adapter: 'codex-desktop', id: sessionId.slice(CODEX_DESKTOP_SENDER.length) }
    : { adapter: 'hyperneo', id: sessionId };
}

export function requireOwnSelfWake(
  schedule: SessionSchedule | null,
  caller: OperationCaller
): Gate<SessionSchedule> {
  const own = caller.sessionId ? selfWakeTarget(caller.sessionId) : null;
  return schedule?.sourceKind === 'self_wake' &&
    own &&
    !schedule.target.daemon &&
    schedule.target.adapter === own.adapter &&
    schedule.target.id === own.id
    ? { value: schedule }
    : fail('not_found: no such schedule.');
}

export function requireScheduleStatus(
  schedule: SessionSchedule | null,
  status: SessionSchedule['status'] | null
): Gate<SessionSchedule> {
  if (!schedule) return fail('not_found: no such schedule.');
  return status === null || schedule.status === status
    ? { value: schedule }
    : fail(`wrong_status: the schedule is ${schedule.status}, not ${status}.`);
}

export function createSessionScheduleOperations(
  scheduler: SessionScheduler,
  notified?: (conversationId: string) => void
) {
  const byId = (pipeline: ReturnType<SuperPipeFactory>, status: SessionSchedule['status'] | null) =>
    (pipeline as PipelineAPI)
      .input(['input', 'caller'])
      .pipe(admitScheduleCaller, 'caller', 'result:outcome')
      .pipe(
        (input: z.infer<typeof ById>) =>
          gatewayFor(scheduler.db).call(sessionScheduleProgressReads, 'access', input.scheduleId),
        'input',
        'snapshot'
      )
      .pipe(
        (
          caller: OperationCaller,
          snapshot: ScheduleAccess & { schedule: SessionSchedule | null }
        ) =>
          requireScheduleStatus(
            canAccessSchedule(caller, snapshot) ? snapshot.schedule : null,
            status
          ),
        ['outcome', 'snapshot'],
        'result:outcome'
      );

  const journalPreview = (superpipe({})('schedule.check.preview') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(admitScheduleCaller, 'caller', 'result:outcome')
    .pipe(
      async (input: z.infer<typeof JournalDraft>, caller: OperationCaller) => {
        if (!canReadOwner(caller, input.owner)) return fail('owner_changed');
        const title = await gatewayFor(scheduler.db).call(
          sessionScheduleProgressReads,
          'journalTitle',
          input.owner,
          input.goalId
        );
        if (!title) return fail('source_changed');
        const times = previewTimes({ ...input, note: title }, Date.now());
        if ('reason' in times) return times;
        return {
          value: {
            ...input,
            ...times.value,
            title,
            requestId: generateUUID(),
            executor: 'daemon',
            action: 'goal_journal_check',
            evidence: 'journal_cursor',
            reporting: 'scheduled',
          },
        };
      },
      ['input', 'outcome'],
      'result:outcome'
    )
    .pipe(
      (fields: z.infer<typeof JournalFields>) => ({
        ok: true,
        preview: { ...fields, proof: journalMac(fields).toString('hex') },
      }),
      'outcome',
      'outcome'
    )
    .endAsync('outcome');

  const journalSave = (superpipe({})('schedule.check.save') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(admitScheduleCaller, 'caller', 'result:outcome')
    .pipe(
      ({ preview, confirmRecurring }: z.infer<typeof JournalSave>, caller: OperationCaller) => {
        if (!isLocalUser(caller) || !confirmRecurring) return fail('confirmation_required');
        const { proof, ...fields } = preview;
        return timingSafeEqual(journalMac(fields), Buffer.from(proof, 'hex'))
          ? { value: fields }
          : fail('preview_changed');
      },
      ['input', 'outcome'],
      'result:outcome'
    )
    .pipe(
      (fields: z.infer<typeof JournalFields>) =>
        gatewayFor(scheduler.db).call(sessionScheduleCreateWrites, 'journal', fields),
      'outcome',
      'outcome'
    )
    .endAsync('outcome');

  const preview = (superpipe({})('schedule.reminder.preview') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(admitScheduleCaller, 'caller', 'result:outcome')
    .pipe(
      (caller: OperationCaller, { owner }: z.infer<typeof ReminderDraft>) =>
        canReadOwner(caller, owner) ? { value: owner } : fail('owner_changed'),
      ['outcome', 'input'],
      'result:outcome'
    )
    .pipe(
      async (
        owner: string,
        { edit }: z.infer<typeof ReminderDraft>,
        caller: OperationCaller
      ): Promise<Gate<Previous>> => {
        const gateway = gatewayFor(scheduler.db);
        if (edit) {
          if (!isLocalUser(caller)) return fail('confirmation_required');
          const prior = await gateway.call(sessionScheduleProgressReads, 'editable', owner, edit);
          return prior ? { value: prior } : fail('refresh_reminder');
        }
        const current = await gateway.call(sessionScheduleProgressReads, 'directOwner');
        return current === owner ? { value: null } : fail('owner_changed');
      },
      ['outcome', 'input', 'caller'],
      'result:outcome'
    )
    .pipe(
      (input: z.infer<typeof ReminderDraft>, previous: Previous) =>
        previewTimes(input, Date.now(), previous),
      ['input', 'outcome'],
      'result:outcome'
    )
    .pipe(
      (draft: z.infer<typeof ReminderDraft>, times: { previewAt: number; dates: number[] }) => ({
        ok: true,
        preview: {
          ...draft,
          ...times,
          requestId: generateUUID(),
          title: reminderTitle(draft.note),
          action: 'direct_reminder',
          executor: 'daemon',
          evidence: 'notification_recorded',
          reporting: 'conversation',
        },
      }),
      ['input', 'outcome'],
      'outcome'
    )
    .pipe(
      ({ preview }: { preview: z.infer<typeof PreviewFields> }) => ({
        ok: true,
        preview: { ...preview, proof: previewMac(preview).toString('hex') },
      }),
      'outcome',
      'outcome'
    )
    .endAsync('outcome');

  const save = (superpipe({})('schedule.reminder.save') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(admitScheduleCaller, 'caller', 'result:outcome')
    .pipe(
      (caller: OperationCaller, { preview, confirmRecurring }: z.infer<typeof SaveReminder>) => {
        if (preview.edit && !isLocalUser(caller)) return fail('confirmation_required');
        if (!canReadOwner(caller, preview.owner)) return fail('owner_changed');
        if (preview.cadence.kind !== 'once' && (!isLocalUser(caller) || !confirmRecurring))
          return fail('confirmation_required');
        return { value: preview };
      },
      ['outcome', 'input'],
      'result:outcome'
    )
    .pipe(
      (preview: z.infer<typeof ReminderPreview>) => {
        const { proof, ...fields } = preview;
        if (!timingSafeEqual(previewMac(fields), Buffer.from(proof, 'hex')))
          return fail('preview_changed');
        if (preview.edit) return { value: preview };
        const times = previewTimes(preview, preview.previewAt);
        if ('reason' in times) return times;
        const dates = times.value.dates;
        if (
          dates.length !== preview.dates.length ||
          dates.some((at, index) => at !== preview.dates[index]) ||
          reminderTitle(preview.note) !== preview.title
        )
          return fail('preview_changed');
        return { value: preview };
      },
      'outcome',
      'result:outcome'
    )
    .pipe(
      (preview: z.infer<typeof ReminderPreview>) =>
        gatewayFor(scheduler.db).call(sessionScheduleCreateWrites, 'direct', {
          owner: preview.owner,
          requestId: preview.requestId,
          note: preview.note,
          cadence: preview.cadence,
          previewAt: preview.previewAt,
          ...(preview.edit && { revision: { edit: preview.edit, next: preview.dates[0] } }),
        }),
      'outcome',
      'outcome'
    )
    .endAsync('outcome');

  const create = (superpipe({})('schedule.session.create') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(admitScheduleCaller, 'caller', 'result:outcome')
    .pipe(
      (input: z.infer<typeof Create>) => {
        const cadence = requireValidCadence(input.cadence);
        return 'reason' in cadence ? fail(cadence.reason) : { value: input };
      },
      'input',
      'result:outcome'
    )
    .pipe(
      async (input: z.infer<typeof Create>, caller: OperationCaller) => ({
        ok: true as const,
        schedule: await scheduler.createAsync({
          target: input.target,
          sourceKind: 'reminder',
          sourceId: generateUUID(),
          note: input.note,
          cadence: input.cadence,
          nudgeEvery: input.nudgeEvery,
          createdBySession: caller.sessionId ?? null,
        }),
      }),
      ['outcome', 'caller'],
      'outcome'
    )
    .endAsync('outcome');

  const list = (superpipe({})('schedule.session.list') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(admitScheduleCaller, 'caller', 'result:outcome')
    .pipe(
      (caller: OperationCaller, { target, scope }: z.infer<typeof List>) => {
        if (scope !== 'owner') return { value: { target } };
        if (target?.adapter !== 'hyperneo' || target.daemon || !target.id.startsWith('neo:'))
          return fail('Owner scope requires a local Neo conversation target.');
        if (!canReadOwner(caller, target.id))
          return fail('Owner scope belongs to the current conversation.');
        return { value: { owner: target.id } };
      },
      ['outcome', 'input'],
      'result:outcome'
    )
    .pipe(
      async (query: { owner: string } | { target?: SessionSchedule['target'] }) => {
        const gateway = gatewayFor(scheduler.db);
        if ('owner' in query) return gateway.call(sessionScheduleProgressReads, 'currentReminders');
        return { rows: await gateway.call(sessionScheduleProgressReads, 'list', query.target) };
      },
      'outcome',
      'snapshot'
    )
    .pipe(
      (
        query: { owner?: string },
        snapshot: { current?: string; rows: SessionSchedule[] }
      ): Gate<SessionSchedule[]> =>
        query.owner !== undefined && query.owner !== snapshot.current
          ? fail('No matching local Neo conversation.')
          : { value: snapshot.rows },
      ['outcome', 'snapshot'],
      'result:outcome'
    )
    .pipe(
      (rows: SessionSchedule[], input: z.infer<typeof List>): SessionScheduleListResult => ({
        ok: true,
        ...(input.scope && { scope: input.scope }),
        schedules: rows.map((schedule) => ({
          ...schedule,
          sourceLabel:
            ownerOnlySchedule(schedule.sourceKind) && schedule.note
              ? reminderTitle(schedule.note)
              : (scheduler.source(schedule.sourceKind)?.label?.(schedule.sourceId, schedule.note) ??
                null),
        })),
      }),
      ['outcome', 'input'],
      'outcome'
    )
    .endAsync('outcome');

  const pause = byId(superpipe({})('schedule.session.pause'), 'active')
    .pipe(
      async (schedule: SessionSchedule) => {
        const paused = await gatewayFor(scheduler.db).call(
          sessionScheduleRunWrites,
          'pause',
          schedule
        );
        return paused ? { ok: true as const, schedule: paused } : BUSY;
      },
      'outcome',
      'outcome'
    )
    .endAsync('outcome');
  const resume = byId(superpipe({})('schedule.session.resume'), 'paused')
    .pipe(
      (input: z.infer<typeof Resume>, caller: OperationCaller) =>
        isLocalUser(caller) &&
        input.confirmOverdueAt !== undefined &&
        input.confirmOverdueAt <= Date.now()
          ? input.confirmOverdueAt
          : null,
      ['input', 'caller'],
      'confirmedAt'
    )
    .pipe(
      (schedule: SessionSchedule, confirmedAt: number | null) =>
        gatewayFor(scheduler.db).call(sessionScheduleRunWrites, 'resume', schedule, confirmedAt),
      ['outcome', 'confirmedAt'],
      'resumed'
    )
    .pipe(
      (resumed: SessionSchedule | { overdueAt: number } | null, caller: OperationCaller) => {
        if (!resumed) return BUSY;
        if (!('overdueAt' in resumed)) return { ok: true as const, schedule: resumed };
        if (!isLocalUser(caller))
          return fail('overdue: only the local user can confirm this reminder.').reason;
        return {
          ok: false as const,
          reason: 'overdue: confirm this reminder before resuming.',
          overdueAt: resumed.overdueAt,
        };
      },
      ['resumed', 'caller'],
      'outcome'
    )
    .endAsync('outcome');
  const deleteSchedule = (pipeline: PipelineAPI) =>
    pipeline
      .pipe(
        async (schedule: SessionSchedule) =>
          (await gatewayFor(scheduler.db).call(
            sessionScheduleRunWrites,
            'remove',
            schedule.id,
            schedule.pendingJobId
          ))
            ? { ok: true as const, schedule }
            : BUSY,
        'outcome',
        'outcome'
      )
      .endAsync('outcome');

  const remove = deleteSchedule(byId(superpipe({})('schedule.session.delete'), null));

  const refreshReminder = fail('changed: refresh the reminder before ending it.');
  const runReminder = byId(superpipe({})('schedule.reminder.run'), 'active')
    .pipe(
      (
        row: SessionSchedule,
        input: z.infer<typeof RunReminder>,
        caller: OperationCaller
      ): Gate<number> =>
        isLocalUser(caller) &&
        row.sourceKind === 'direct_reminder' &&
        row.updatedAt === input.updatedAt &&
        row.pendingJobId === input.pendingJobId &&
        row.nextRunAt !== null &&
        row.nextRunAt > Date.now() &&
        (input.confirmPeriodAt === undefined || row.nextRunAt === input.confirmPeriodAt)
          ? { value: row.nextRunAt }
          : fail('refresh_reminder'),
      ['outcome', 'input', 'caller'],
      'result:outcome'
    )
    .pipe(
      async (periodAt: number, input: z.infer<typeof RunReminder>) => {
        if (input.confirmPeriodAt === undefined) return { ok: true, recorded: false, periodAt };
        const receipt = await gatewayFor(scheduler.db).call(
          sessionScheduleRunWrites,
          'runNow',
          input.scheduleId,
          input.updatedAt,
          input.pendingJobId,
          periodAt
        );
        if (!receipt) return fail('refresh_reminder').reason;
        if (receipt.created) notified?.(receipt.conversationId);
        return { ok: true, recorded: true, periodAt };
      },
      ['outcome', 'input'],
      'outcome'
    )
    .endAsync('outcome');

  const endReminder = byId(superpipe({})('schedule.reminder.end'), null)
    .pipe(
      (
        schedule: SessionSchedule,
        input: z.infer<typeof EndReminder>,
        snapshot: ScheduleAccess
      ): Gate<SessionSchedule> =>
        snapshot.reminder &&
        snapshot.owner &&
        schedule.status !== 'done' &&
        schedule.updatedAt === input.updatedAt &&
        schedule.pendingJobId === input.pendingJobId
          ? { value: schedule }
          : refreshReminder,
      ['outcome', 'input', 'snapshot'],
      'result:outcome'
    )
    .pipe(
      async (schedule: SessionSchedule) => {
        const ended = await gatewayFor(scheduler.db).call(
          sessionScheduleRunWrites,
          'endReminder',
          schedule
        );
        return ended ? { ok: true as const, schedule: ended } : refreshReminder.reason;
      },
      'outcome',
      'outcome'
    )
    .endAsync('outcome');

  const runs = (superpipe({})('schedule.session.runs') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(admitScheduleCaller, 'caller', 'result:outcome')
    .pipe(
      (input: z.infer<typeof Runs>) =>
        gatewayFor(scheduler.db).call(
          sessionScheduleProgressReads,
          'runs',
          input.scheduleId,
          input.limit
        ),
      'input',
      'snapshot'
    )
    .pipe(
      (
        caller: OperationCaller,
        snapshot: ScheduleAccess & { history: SessionScheduleRun[] | null }
      ) =>
        snapshot.history === null || !canAccessSchedule(caller, snapshot)
          ? fail('not_found: no such schedule.').reason
          : { ok: true as const, runs: snapshot.history },
      ['outcome', 'snapshot'],
      'outcome'
    )
    .endAsync('outcome');

  const admitSelfWakeCaller = async (caller: OperationCaller): Promise<Gate<OperationCaller>> =>
    caller.sessionId &&
    (await gatewayFor(scheduler.db).call(
      workStartedSessionReads,
      'trustedWorker',
      selfWakeTarget(caller.sessionId)
    ))
      ? { value: caller }
      : fail('forbidden: only a worker HyperNeo started schedules its own wake.');
  const self = (pipeline: ReturnType<SuperPipeFactory>) =>
    (pipeline as PipelineAPI)
      .input(['input', 'caller'])
      .pipe(admitSelfWakeCaller, 'caller', 'result:outcome');
  const selfCreate = self(superpipe({})('schedule.self.create'))
    .pipe(
      (input: z.infer<typeof SelfCreate>) => requireSelfWakeCadence(input.cadence),
      'input',
      'result:outcome'
    )
    .pipe(
      (input: z.infer<typeof SelfCreate>, caller: OperationCaller) =>
        gatewayFor(scheduler.db).call(
          sessionScheduleCreateWrites,
          'createWithStatus',
          {
            target: selfWakeTarget(caller.sessionId as string),
            sourceKind: 'self_wake',
            sourceId: caller.sessionId as string,
            note: input.note,
            cadence: input.cadence,
            nudgeEvery: 1,
            createdBySession: caller.sessionId as string,
          },
          Date.now()
        ),
      ['input', 'caller'],
      'receipt'
    )
    .pipe(
      ({ created, schedule }: { created: boolean; schedule: SessionSchedule }) =>
        created
          ? { ok: true as const, schedule }
          : fail('exists: this session already has a self-wake schedule; delete it first.').reason,
      'receipt',
      'outcome'
    )
    .endAsync('outcome');

  const selfList = self(superpipe({})('schedule.self.list'))
    .pipe(
      async (caller: OperationCaller): Promise<SessionScheduleListResult> => ({
        ok: true as const,
        schedules: (
          await gatewayFor(scheduler.db).call(
            sessionScheduleProgressReads,
            'selfWakes',
            selfWakeTarget(caller.sessionId as string)
          )
        ).map((schedule) => ({
          ...schedule,
          sourceLabel: schedule.note,
        })),
      }),
      'caller',
      'outcome'
    )
    .endAsync('outcome');

  const selfDelete = deleteSchedule(
    self(superpipe({})('schedule.self.delete')).pipe(
      async (input: z.infer<typeof ById>, caller: OperationCaller) =>
        requireOwnSelfWake(
          await gatewayFor(scheduler.db).call(
            sessionScheduleProgressReads,
            'get',
            input.scheduleId
          ),
          caller
        ),
      ['input', 'caller'],
      'result:outcome'
    )
  );

  type Run = (input: unknown, caller: OperationCaller) => unknown;
  const policy = (safetyClass: 'read' | 'mutate' | 'destructive') => ({
    safetyClass,
    roles: ['neo' as const],
  });
  const selfPolicy = (safetyClass: 'read' | 'mutate' | 'destructive') => ({
    safetyClass,
    roles: ['universal_read' as const],
  });
  return [
    defineOperation({
      name: 'schedule.check.preview',
      description:
        'Preview a registered read-only check in this conversation. Results stay in Scheduled without a model call.',
      inputSchema: JournalDraft,
      resultSchema: z.union([
        ListFailure,
        z.object({ ok: z.literal(true), preview: JournalPreview }),
      ]),
      policy: policy('read'),
      execute: async (input, caller) =>
        (journalPreview as Run)(input, caller) as
          | { ok: true; preview: z.infer<typeof JournalPreview> }
          | Rejection,
    }),
    defineOperation({
      name: 'schedule.check.save',
      description:
        'Save an unchanged check preview after local user confirmation. Reuse the same preview on retry.',
      inputSchema: JournalSave,
      resultSchema: SavedReminder,
      policy: policy('mutate'),
      execute: async (input, caller) =>
        (journalSave as Run)(input, caller) as z.infer<typeof SavedReminder>,
    }),
    defineOperation({
      name: 'schedule.reminder.run',
      description:
        'Preview the next direct reminder occurrence. A local user may confirm that period to record it now instead of at its scheduled time.',
      inputSchema: RunReminder,
      resultSchema: RunReminderResult,
      policy: policy('mutate'),
      execute: async (input, caller) =>
        (runReminder as Run)(input, caller) as z.infer<typeof RunReminderResult>,
    }),
    defineOperation({
      name: 'schedule.reminder.end',
      description:
        'End an active or paused reminder from its current list revision and keep its history.',
      inputSchema: EndReminder,
      resultSchema: ScheduleResult,
      policy: policy('destructive'),
      execute: async (input, caller) =>
        (endReminder as Run)(input, caller) as z.infer<typeof ScheduleResult>,
    }),
    defineOperation({
      name: 'schedule.reminder.preview',
      description:
        'Preview a direct notification in the current local Neo conversation without saving it. Supply its neo: owner, note and IANA timezone. Use a future once.at in epoch milliseconds, everyMs of at least 60000, or five-field cron with cadence.timezone matching timezone. No worker or model runs when the reminder fires.',
      inputSchema: ReminderDraft,
      resultSchema: z.union([
        ListFailure,
        z.object({ ok: z.literal(true), preview: ReminderPreview }),
      ]),
      policy: policy('read'),
      execute: async (input, caller) =>
        (preview as Run)(input, caller) as
          | { ok: true; preview: z.infer<typeof ReminderPreview> }
          | Rejection,
    }),
    defineOperation({
      name: 'schedule.reminder.save',
      description:
        'Save the unchanged output of schedule.reminder.preview to notify this conversation directly. For recurring reminders the local user must set confirmRecurring to true. Reuse the same preview when retrying. After a daemon restart, check existing reminders before requesting a fresh preview.',
      inputSchema: SaveReminder,
      resultSchema: SavedReminder,
      policy: policy('mutate'),
      execute: async (input, caller) =>
        (save as Run)(input, caller) as z.infer<typeof SavedReminder>,
    }),
    defineOperation({
      name: 'schedule.self.create',
      description:
        'Schedule your own wake-ups. Workers HyperNeo started only (HyperNeo sessions and Codex Desktop threads); the target is always your session, and a session has at most one. Cadence every (everyMs, at least 60000), cron (five fields, timezone) or once (at, a future epoch-ms time). Each due time sends you the note while you are idle; a due time while you are busy is skipped. Limited to 1500 runs a day. Delete it with schedule.self.delete when the task no longer needs it.',
      inputSchema: SelfCreate,
      resultSchema: ScheduleResult,
      policy: selfPolicy('mutate'),
      execute: async (input, caller) =>
        (selfCreate as Run)(input, caller) as z.infer<typeof ScheduleResult>,
    }),
    defineOperation({
      name: 'schedule.self.list',
      description: "List your session's self-wake schedule.",
      inputSchema: z.object({}),
      resultSchema: SelfListResult,
      policy: selfPolicy('read'),
      execute: async (input, caller) =>
        (selfList as Run)(input, caller) as z.infer<typeof SelfListResult>,
    }),
    defineOperation({
      name: 'schedule.self.delete',
      description:
        'Delete your self-wake schedule to stop waking, or before creating one with a new cadence.',
      inputSchema: ById,
      resultSchema: ScheduleResult,
      policy: selfPolicy('destructive'),
      execute: async (input, caller) =>
        (selfDelete as Run)(input, caller) as z.infer<typeof ScheduleResult>,
    }),
    defineOperation({
      name: 'schedule.session.create',
      description:
        'Create a reminder schedule. Cadence every (everyMs, at least one minute), cron (cron, timezone) or once (at, a future epoch-ms time). every and cron are fact-driven: they set check times, not forced turns; after the first delivery, unchanged reminders stay quiet and back off, because due time is not a new fact. once always fires: it delivers at its time even if nothing changed, waits while the target is busy, then the schedule is done. An uncertain external send is never resent: it is checked by its receipt, or without one the schedule ends with delivery unconfirmed. nudgeEvery is legacy compatibility only. The target is a work ref from work.find. Neo or the user only.',
      inputSchema: Create,
      resultSchema: ScheduleResult,
      policy: policy('mutate'),
      execute: async (input, caller) =>
        (create as Run)(input, caller) as z.infer<typeof ScheduleResult>,
    }),
    defineOperation({
      name: 'schedule.session.list',
      description:
        "List session schedules, or only a target session's, with cadence and last outcome. Use scope owner with the current local Neo target to include delegated reminders.",
      inputSchema: List,
      resultSchema: ListResult,
      policy: policy('read'),
      execute: async (input, caller) => (list as Run)(input, caller) as z.infer<typeof ListResult>,
    }),
    defineOperation({
      name: 'schedule.session.runs',
      description:
        "List a session schedule's newest runs first (limit, default 100): due time, fired time, outcome, skip reason and the message id when one was sent.",
      inputSchema: Runs,
      resultSchema: RunsResult,
      policy: policy('read'),
      execute: async (input, caller) => (runs as Run)(input, caller) as z.infer<typeof RunsResult>,
    }),
    defineOperation({
      name: 'schedule.session.pause',
      description: 'Pause an active session schedule.',
      inputSchema: ById,
      resultSchema: ScheduleResult,
      policy: policy('mutate'),
      execute: async (input, caller) =>
        (pause as Run)(input, caller) as z.infer<typeof ScheduleResult>,
    }),
    defineOperation({
      name: 'schedule.session.resume',
      description:
        'Resume a paused session schedule from now. Only a local user can confirm an overdue reminder with confirmOverdueAt matching its original time.',
      inputSchema: Resume,
      resultSchema: ResumeResult,
      policy: policy('mutate'),
      execute: async (input, caller) =>
        (resume as Run)(input, caller) as z.infer<typeof ResumeResult>,
    }),
    defineOperation({
      name: 'schedule.session.delete',
      description: 'Delete a session schedule.',
      inputSchema: ById,
      resultSchema: ScheduleResult,
      policy: policy('destructive'),
      execute: async (input, caller) =>
        (remove as Run)(input, caller) as z.infer<typeof ScheduleResult>,
    }),
  ];
}
