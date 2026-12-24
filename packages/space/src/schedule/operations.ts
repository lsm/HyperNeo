import { errorMessage as failureMessage } from '../../../daemon/src/lib/utils/error-message.ts';
import type { Session, TaskSchedule } from '@hyperneo/shared';
import superpipe, { type PipelineAPI, type SuperPipeFactory } from 'superpipe';
import { z } from 'zod';
import {
  defineOperation,
  type OperationCaller,
  type OperationCallerRole,
  type OperationDefinition,
  type OperationPolicy,
} from '../../../daemon/src/lib/operations/registry.ts';
import {
  admitSpaceCaller,
  type SpaceCallerAdmission,
  type SpaceCallerRejection,
} from '../../../daemon/src/lib/operations/space-caller-admission.ts';
import type { ScheduleService } from '../../../daemon/src/lib/schedule/schedule-service.ts';

export interface ScheduleAuditEntry {
  readonly toolName: string;
  readonly spaceId: string;
  readonly caller: OperationCaller;
  readonly paramsSummary: Record<string, unknown>;
}

export interface ScheduleOperationDependencies {
  readonly schedules: Pick<
    ScheduleService,
    | 'createSchedule'
    | 'listSchedules'
    | 'getSchedule'
    | 'ensureSchedulePaused'
    | 'resumeSchedule'
    | 'deleteScheduleAsync'
  >;
  readonly getSession: (sessionId: string) => Session | null;
  readonly sessionSpaceId: (session: Session) => string | undefined;
  readonly audit?: (entry: ScheduleAuditEntry) => void;
}

const TaskScheduleSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  title: z.string(),
  description: z.string(),
  priority: z.enum(['low', 'normal', 'high', 'urgent']),
  preferredWorkflowId: z.string().nullable(),
  labels: z.array(z.string()),
  metadata: z.record(z.string(), z.unknown()),
  triggerType: z.enum(['cron', 'at']),
  cronExpression: z.string().nullable(),
  runAt: z.number().nullable(),
  timezone: z.string(),
  nextRunAt: z.number().nullable(),
  lastRunAt: z.number().nullable(),
  lastCreatedTaskId: z.string().nullable(),
  pendingJobId: z.string().nullable(),
  status: z.enum(['active', 'paused', 'completed']),
  createdByAgent: z.string().nullable(),
  createdBySession: z.string().nullable(),
  createdAt: z.number(),
  goalId: z.string().nullable().optional(),
  updatedAt: z.number(),
}) satisfies z.ZodType<TaskSchedule>;

const ScheduleRejectionSchema = z.object({
  ok: z.literal(false),
  reason: z.enum([
    'space_scope_required',
    'space_mismatch',
    'denied',
    'schedule_not_found',
    'modified_concurrently',
    'rejected',
  ]),
  message: z.string(),
});

const ScheduleResultSchema = z.union([
  z.object({ ok: z.literal(true), schedule: TaskScheduleSchema }),
  ScheduleRejectionSchema,
]);

const ScheduleListResultSchema = z.union([
  z.object({ ok: z.literal(true), schedules: z.array(TaskScheduleSchema) }),
  ScheduleRejectionSchema,
]);

const ScheduleDeleteResultSchema = z.union([
  z.object({ ok: z.literal(true) }),
  ScheduleRejectionSchema,
]);

type ScheduleRejection = z.infer<typeof ScheduleRejectionSchema>;
type ScheduleResult = z.infer<typeof ScheduleResultSchema>;
type ScheduleListResult = z.infer<typeof ScheduleListResultSchema>;
type ScheduleDeleteResult = z.infer<typeof ScheduleDeleteResultSchema>;

const SpaceScopeSchema = z
  .string()
  .min(1)
  .optional()
  .describe('Space to act in. Ignored for agents, whose Space comes from their session.');

const CreateScheduleInputSchema = z
  .object({
    spaceId: SpaceScopeSchema,
    title: z.string().min(1),
    description: z.string(),
    priority: z.enum(['low', 'normal', 'high', 'urgent']).optional(),
    workflowId: z.string().min(1).optional(),
    labels: z.array(z.string()).optional(),
    triggerType: z.enum(['cron', 'at']),
    cronExpression: z.string().min(1).optional(),
    runAt: z.number().optional(),
    timezone: z.string().min(1).optional(),
  })
  .strict();

const ListSchedulesInputSchema = z
  .object({
    spaceId: SpaceScopeSchema,
    status: z.enum(['active', 'paused', 'completed']).optional(),
  })
  .strict();

const ScheduleRefInputSchema = z
  .object({ spaceId: SpaceScopeSchema, scheduleId: z.string().min(1) })
  .strict();

const UpdateScheduleInputSchema = z
  .object({
    spaceId: SpaceScopeSchema,
    scheduleId: z.string().min(1),
    status: z
      .enum(['active', 'paused'])
      .describe('The status the schedule should have once the call returns.'),
  })
  .strict();

type CreateScheduleInput = z.infer<typeof CreateScheduleInputSchema>;
type ListSchedulesInput = z.infer<typeof ListSchedulesInputSchema>;
type ScheduleRefInput = z.infer<typeof ScheduleRefInputSchema>;
type UpdateScheduleInput = z.infer<typeof UpdateScheduleInputSchema>;

export type ScheduleTransition = 'pause' | 'resume' | 'none';

const SCOPE_MESSAGES: Record<SpaceCallerRejection, string> = {
  space_scope_required: 'A Space is required: pass spaceId, or call from a session inside a Space.',
  space_mismatch: 'The requested spaceId does not match the calling session Space.',
  denied: 'This caller may not use Space schedules.',
};

function reject(reason: ScheduleRejection['reason'], message: string): ScheduleRejection {
  return { ok: false, reason, message };
}

function recordScheduleAudit(deps: ScheduleOperationDependencies, entry: ScheduleAuditEntry): void {
  try {
    deps.audit?.(entry);
  } catch {}
}

export function resolveScheduleScope(
  input: { spaceId?: string },
  caller: OperationCaller,
  deps: ScheduleOperationDependencies,
  admission: SpaceCallerAdmission
): { value: string } | { reason: ScheduleRejection } {
  const scope = admitSpaceCaller(caller, input.spaceId, {
    ...admission,
    getSession: deps.getSession,
    sessionSpaceId: deps.sessionSpaceId,
  });
  return 'value' in scope ? scope : { reason: reject(scope.reason, SCOPE_MESSAGES[scope.reason]) };
}

export function requireScheduleInSpace(
  spaceId: string,
  input: ScheduleRefInput,
  deps: ScheduleOperationDependencies
): { value: TaskSchedule } | { reason: ScheduleRejection } {
  const schedule = deps.schedules.getSchedule(input.scheduleId);
  return schedule && schedule.spaceId === spaceId
    ? { value: schedule }
    : { reason: reject('schedule_not_found', `Schedule not found: ${input.scheduleId}`) };
}

export function createScheduleRecord(
  spaceId: string,
  input: CreateScheduleInput,
  caller: OperationCaller,
  deps: ScheduleOperationDependencies
): ScheduleResult {
  let schedule: TaskSchedule;
  try {
    schedule = deps.schedules.createSchedule({
      spaceId,
      title: input.title,
      description: input.description ?? '',
      priority: input.priority,
      preferredWorkflowId: input.workflowId ?? null,
      labels: input.labels,
      triggerType: input.triggerType,
      cronExpression: input.cronExpression ?? null,
      runAt: input.runAt ?? null,
      timezone: input.timezone,
      createdByAgent: caller.agentName ?? null,
      createdBySession: caller.sessionId ?? null,
    });
  } catch (err) {
    return reject('rejected', failureMessage(err));
  }
  recordScheduleAudit(deps, {
    toolName: 'schedule.create',
    spaceId,
    caller,
    paramsSummary: {
      title: input.title,
      trigger_type: input.triggerType,
      cron_expression: input.cronExpression,
      run_at: input.runAt,
      timezone: input.timezone,
    },
  });
  return { ok: true, schedule };
}

export function listScheduleRecords(
  spaceId: string,
  input: ListSchedulesInput,
  deps: ScheduleOperationDependencies
): ScheduleListResult {
  try {
    return { ok: true, schedules: deps.schedules.listSchedules(spaceId, input.status) };
  } catch (err) {
    return reject('rejected', failureMessage(err));
  }
}

export function readScheduleRecord(schedule: TaskSchedule): ScheduleResult {
  return { ok: true, schedule };
}

export function planScheduleStatusUpdate(
  schedule: TaskSchedule,
  input: UpdateScheduleInput
): ScheduleTransition {
  if (schedule.status === input.status) return 'none';
  return input.status === 'paused' ? 'pause' : 'resume';
}

export async function applyScheduleTransition(
  schedule: TaskSchedule,
  caller: OperationCaller,
  deps: ScheduleOperationDependencies,
  transition: ScheduleTransition,
  operationName: string
): Promise<ScheduleResult> {
  let updated = schedule;
  if (transition !== 'none') {
    try {
      updated =
        transition === 'pause'
          ? await deps.schedules.ensureSchedulePaused(schedule.id)
          : deps.schedules.resumeSchedule(schedule.id);
    } catch (err) {
      return reject('rejected', failureMessage(err));
    }
  }
  recordScheduleAudit(deps, {
    toolName: operationName,
    spaceId: schedule.spaceId,
    caller,
    paramsSummary: { schedule_id: schedule.id, transition },
  });
  return { ok: true, schedule: updated };
}

export async function deleteScheduleRecord(
  schedule: TaskSchedule,
  caller: OperationCaller,
  deps: ScheduleOperationDependencies
): Promise<ScheduleDeleteResult> {
  let deleted: boolean;
  try {
    deleted = await deps.schedules.deleteScheduleAsync(schedule.id);
  } catch (err) {
    return reject('rejected', failureMessage(err));
  }
  if (!deleted) {
    return reject(
      'modified_concurrently',
      'Schedule was modified concurrently (e.g. a fire job advanced it). Please retry.'
    );
  }
  recordScheduleAudit(deps, {
    toolName: 'schedule.delete',
    spaceId: schedule.spaceId,
    caller,
    paramsSummary: { schedule_id: schedule.id },
  });
  return { ok: true };
}

const READ_ADMISSION: SpaceCallerAdmission = { readOnly: true };
const WRITE_ADMISSION: SpaceCallerAdmission = { readOnly: false };

const READ_ROLES: readonly OperationCallerRole[] = ['long_term_agent', 'workflow_worker', 'neo'];
const WRITE_ROLES: readonly OperationCallerRole[] = ['long_term_agent', 'neo'];

const READ_POLICY: OperationPolicy = { safetyClass: 'read', roles: READ_ROLES };
const MUTATE_POLICY: OperationPolicy = { safetyClass: 'mutate', roles: WRITE_ROLES };
const DESTRUCTIVE_POLICY: OperationPolicy = { safetyClass: 'destructive', roles: WRITE_ROLES };

const SCOPE_NOTE =
  'Human (RPC) callers pass spaceId; agent (MCP) callers inherit the Space of their own session and may not override it. Neo (MCP) callers name any Space.';

function schedulePipeline<Input, Result>(
  named: ReturnType<SuperPipeFactory>,
  stages: (pipeline: PipelineAPI) => PipelineAPI
): (input: Input, caller: OperationCaller) => Promise<Result> {
  const scoped = (named as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(resolveScheduleScope, ['input', 'caller', 'deps', 'admission'], 'result:outcome');
  return stages(scoped).endAsync('outcome') as (
    input: Input,
    caller: OperationCaller
  ) => Promise<Result>;
}

export function createScheduleOperations(
  deps: ScheduleOperationDependencies
): OperationDefinition[] {
  const write = { deps, admission: WRITE_ADMISSION };
  const read = { deps, admission: READ_ADMISSION };

  const create = schedulePipeline<CreateScheduleInput, ScheduleResult>(
    superpipe(write)('schedule.create'),
    (pipeline) =>
      pipeline.pipe(createScheduleRecord, ['outcome', 'input', 'caller', 'deps'], 'outcome')
  );
  const list = schedulePipeline<ListSchedulesInput, ScheduleListResult>(
    superpipe(read)('schedule.list'),
    (pipeline) => pipeline.pipe(listScheduleRecords, ['outcome', 'input', 'deps'], 'outcome')
  );
  const get = schedulePipeline<ScheduleRefInput, ScheduleResult>(
    superpipe(read)('schedule.get'),
    (pipeline) =>
      pipeline
        .pipe(requireScheduleInSpace, ['outcome', 'input', 'deps'], 'result:outcome')
        .pipe(readScheduleRecord, 'outcome', 'outcome')
  );
  const update = schedulePipeline<UpdateScheduleInput, ScheduleResult>(
    superpipe({ ...write, operationName: 'schedule.update' })('schedule.update'),
    (pipeline) =>
      pipeline
        .pipe(requireScheduleInSpace, ['outcome', 'input', 'deps'], 'result:outcome')
        .pipe(planScheduleStatusUpdate, ['outcome', 'input'], 'transition')
        .pipe(
          applyScheduleTransition,
          ['outcome', 'caller', 'deps', 'transition', 'operationName'],
          'outcome'
        )
  );
  const remove = schedulePipeline<ScheduleRefInput, ScheduleDeleteResult>(
    superpipe(write)('schedule.delete'),
    (pipeline) =>
      pipeline
        .pipe(requireScheduleInSpace, ['outcome', 'input', 'deps'], 'result:outcome')
        .pipe(deleteScheduleRecord, ['outcome', 'caller', 'deps'], 'outcome')
  );

  return [
    defineOperation({
      name: 'schedule.create',
      policy: MUTATE_POLICY,
      description: `Create a recurring (cron) or one-shot (at) schedule that spawns a real Space task each time it fires. ${SCOPE_NOTE} Returns the created schedule, or a rejection: denied for callers without Space write access, space_scope_required or space_mismatch for scope problems, rejected when the trigger is invalid or the Space is not active.`,
      inputSchema: CreateScheduleInputSchema,
      resultSchema: ScheduleResultSchema,
      execute: (input, caller) => create(input, caller),
    }),
    defineOperation({
      name: 'schedule.list',
      policy: READ_POLICY,
      description: `List every task schedule in a Space with its trigger, next run time, and status. ${SCOPE_NOTE} Workflow workers may read schedules. Returns the schedules, or a rejection.`,
      inputSchema: ListSchedulesInputSchema,
      resultSchema: ScheduleListResultSchema,
      execute: (input, caller) => list(input, caller),
    }),
    defineOperation({
      name: 'schedule.get',
      policy: READ_POLICY,
      description: `Inspect one schedule including its last spawned task and next run time. ${SCOPE_NOTE} Workflow workers may read schedules. Returns the schedule, or schedule_not_found when it is absent or owned by another Space.`,
      inputSchema: ScheduleRefInputSchema,
      resultSchema: ScheduleResultSchema,
      execute: (input, caller) => get(input, caller),
    }),
    defineOperation({
      name: 'schedule.update',
      policy: MUTATE_POLICY,
      description: `Set a schedule's status: paused stops it creating tasks, active returns it to service, recomputing the next run time and re-enqueueing the fire job. ${SCOPE_NOTE} Asking for the status the schedule already has is accepted and changes nothing. Returns the schedule, schedule_not_found, or rejected when the schedule has already completed.`,
      inputSchema: UpdateScheduleInputSchema,
      resultSchema: ScheduleResultSchema,
      execute: (input, caller) => update(input, caller),
    }),
    defineOperation({
      name: 'schedule.delete',
      policy: DESTRUCTIVE_POLICY,
      description: `Permanently delete a schedule and cancel its pending fire job. ${SCOPE_NOTE} Documented autonomy requirement: level 4 (destructive); autonomy enforcement is a later subsystem and is not applied here. Returns ok, schedule_not_found, or modified_concurrently when a fire job advanced the schedule — retry in that case.`,
      inputSchema: ScheduleRefInputSchema,
      resultSchema: ScheduleDeleteResultSchema,
      execute: (input, caller) => remove(input, caller),
    }),
  ];
}
