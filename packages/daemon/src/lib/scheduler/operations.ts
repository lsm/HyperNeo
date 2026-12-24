import { reminderTitle } from './scheduled-task.ts';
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
} from '../../storage/repositories/session-schedule-repository.ts';
import { sessionScheduleRunWrites } from '../../storage/repositories/session-schedule-run-write.ts';
import { workStartedSessionReads } from '../../storage/repositories/work-started-sessions-worker.ts';
import { WorkRefSchema } from '../drivers/types.ts';
import type { WorkAdaptersResultSchema } from '../drivers/work-operations.ts';
import { invokeOperation } from '../operations/invoke.ts';
import { isLocalUser } from '../operations/caller.ts';
import {
  defineOperation,
  type OperationCaller,
  type OperationRegistryProvider,
} from '../operations/registry.ts';
import { MIN_EVERY_MS } from './session-schedule-cadence.ts';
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
});
const CreateReminder = z
  .object({
    owner: z
      .string()
      .regex(/^neo:[^:\s]+$/)
      .meta({ examples: ['neo:example'] }),
    requestId: z.string().uuid(),
    task: z.literal(true).optional(),
    note: Create.shape.note,
    cadence: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('every'), everyMs: z.number().int().min(MIN_EVERY_MS) }),
      z.object({
        kind: z.literal('cron'),
        cron: z
          .string()
          .trim()
          .regex(/^\S+(\s+\S+){4}$/, 'a reminder cron must have exactly five fields'),
        timezone: z.string().min(1),
      }),
      z.object({ kind: z.literal('once'), at: z.number().int() }),
    ]),
  })
  .strict();

const SelfCreate = Create.pick({ cadence: true, note: true });
const List = z.object({ target: WorkRefSchema.optional(), scope: z.literal('owner').optional() });
const ById = z.object({ scheduleId: z.string().min(1) });
const EndReminder = ById.extend({
  updatedAt: z.number().int(),
  pendingJobId: z.string().nullable(),
});
const Resume = ById.extend({ confirmOverdueAt: z.number().int().optional() });
const Runs = ById.extend({
  limit: z.number().int().min(1).max(500).default(100),
  unfiredOnly: z.literal(true).optional(),
});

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
        dueAt: z.number().nullable(),
        firedAt: z.number(),
        outcome: z.string(),
        skipReason: z.string().nullable(),
        messageId: z.string().nullable(),
      })
    ),
  }),
]);

export function admitScheduleCaller(caller: OperationCaller): Gate<OperationCaller> {
  return isLocalUser(caller) || caller.role === 'neo'
    ? { value: caller }
    : fail('This action belongs to Neo or the user.');
}

function canReadOwner(caller: OperationCaller, owner: string): boolean {
  return isLocalUser(caller) || (caller.sessionId === owner && !caller.cloneSessionId);
}

export function requireReminderAuthority(
  caller: OperationCaller,
  reminder: z.infer<typeof CreateReminder>
): Gate<z.infer<typeof CreateReminder>> {
  if (!canReadOwner(caller, reminder.owner)) return fail('owner_changed');
  return isLocalUser(caller) || (!reminder.task && reminder.cadence.kind === 'once')
    ? { value: reminder }
    : fail('local_user_required: only the local user can create a task or a recurring reminder.');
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

type AdapterList = z.infer<typeof WorkAdaptersResultSchema>;

function requireReceivingAdapter<T extends { target: SessionSchedule['target'] }>(
  input: T,
  listed: AdapterList
): Gate<T> {
  if (!listed.ok) return fail(`${listed.reason}: ${listed.detail}`);
  const receiving = listed.value.flatMap(({ id, capabilities }) =>
    capabilities.includes('send') ? [id] : []
  );
  return receiving.includes(input.target.adapter)
    ? { value: input }
    : fail(
        `unknown_adapter: ${input.target.adapter} cannot receive messages ${input.target.daemon ? `on ${input.target.daemon}` : 'here'}. Adapters that can: ${receiving.join(', ')}.`
      );
}

export function createSessionScheduleOperations(
  scheduler: SessionScheduler,
  operations: OperationRegistryProvider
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

  const createReminder = (superpipe({})('schedule.reminder.create') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(admitScheduleCaller, 'caller', 'result:outcome')
    .pipe(requireReminderAuthority, ['outcome', 'input'], 'result:outcome')
    .pipe(
      (reminder: z.infer<typeof CreateReminder>) =>
        gatewayFor(scheduler.db).call(sessionScheduleCreateWrites, 'direct', reminder),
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
      async ({ target: { daemon } }: z.infer<typeof Create>) => {
        const listed = await invokeOperation(
          operations(),
          'work.adapters',
          daemon ? { daemon } : {},
          { source: 'internal', role: 'neo' }
        );
        if (listed.kind !== 'completed') throw new Error(listed.message);
        return listed.value as AdapterList;
      },
      'outcome',
      'listed'
    )
    .pipe(requireReceivingAdapter, ['outcome', 'listed'], 'result:outcome')
    .pipe(
      async (input: z.infer<typeof Create>, caller: OperationCaller) => ({
        ok: true as const,
        schedule: await scheduler.createAsync({
          target: input.target,
          sourceKind: 'reminder',
          sourceId: generateUUID(),
          note: input.note,
          cadence: input.cadence,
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
            ['direct_reminder', 'scheduled_task'].includes(schedule.sourceKind) && schedule.note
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
          input.limit,
          input.unfiredOnly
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
      name: 'schedule.reminder.create',
      description:
        'Create a reminder that posts its note in the current local Neo conversation when due, without a model. Supply the neo: owner, the note, a cadence and a new UUID as requestId; reuse that requestId only to retry the same request. Cadence once (at, a future epoch-ms time), every (everyMs, at least 60000) or cron (five fields, IANA timezone). Only the local user can create a recurring reminder, or set task to create a Todo per occurrence instead. To change a reminder, end it and create a new one.',
      inputSchema: CreateReminder,
      resultSchema: SavedReminder,
      policy: policy('mutate'),
      execute: async (input, caller) =>
        (createReminder as Run)(input, caller) as z.infer<typeof SavedReminder>,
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
        'Create a reminder schedule. Cadence every (everyMs, at least one minute), cron (cron, timezone) or once (at, a future epoch-ms time). every and cron deliver at each due time and skip that time while the target is busy. once waits while the target is busy, delivers, then the schedule is done. A schedule whose target is archived or gone ends, and Neo gets its note. An uncertain external send is never resent: it is checked by its receipt, or without one the schedule ends with delivery unconfirmed. The target is a work ref from work.find. Neo or the user only.',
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
        "List a schedule's newest runs first (limit defaults to 100). Set unfiredOnly to true to omit fired runs before applying the limit. Each row includes due time, fired time, outcome, skip reason and any recorded message or Todo ID.",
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
