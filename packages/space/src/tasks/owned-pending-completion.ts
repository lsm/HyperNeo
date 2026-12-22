import type { Session, SpaceTask } from '@hyperneo/shared';
import superpipe, { type PipelineAPI, type SuperPipeFactory } from 'superpipe';
import { z } from 'zod';
import { Logger } from '../../../daemon/src/lib/logger.ts';
import {
  defineOperation,
  type OperationCaller,
  type OperationDefinition,
} from '../../../daemon/src/lib/operations/registry.ts';
import { TaskWithSpaceFieldsSchema } from '../../../daemon/src/lib/tasks/get-operation.ts';
import { PendingCompletionSupersededError } from '../../../daemon/src/lib/tasks/pending-completion-guard.ts';
import type { SpaceTaskManager } from '../../../daemon/src/lib/tasks/task-manager.ts';
import {
  FAIL_CLOSED_LONG_HORIZON_AGENT_REPO,
  resolveSpaceMcpSessionPolicy,
  type SpaceMcpSessionPolicyContext,
  type SpaceMcpSessionRole,
} from '../../../daemon/src/lib/session-resolution/space-mcp-session-policy.ts';
import { resolveSessionSpaceId } from '../../../daemon/src/lib/session-resolution/space-caller-scope.ts';
import {
  decideAutonomyAdmission,
  HUMAN_ONLY_AUTONOMY_LEVEL,
  resolveEffectiveAutonomyLevel,
} from '../../../daemon/src/lib/tasks/tool-admission-gates.ts';
import {
  normalizePendingCompletion,
  rejectPendingCompletion,
  dispatchPendingCompletion,
  readPendingCompletionResult,
  type PendingCompletionInput,
  type PendingCompletionDependencies,
} from '../../../daemon/src/lib/tasks/pending-completion.ts';

const log = new Logger('OwnedPendingCompletion');

type DecisionRejection = {
  accepted: false;
  reason:
    | 'pending_completion_denied'
    | 'pending_completion_unavailable'
    | 'pending_completion_superseded'
    | 'task_not_found'
    | 'task_not_in_review';
  detail: string;
};
type Gate<T> = { value: T } | { reason: DecisionRejection };
const reject = (reason: DecisionRejection['reason'], detail: string) => ({
  reason: { accepted: false as const, reason, detail },
});
type CompletionActor = {
  source: OperationCaller['source'];
  session?: Session;
  spaceId?: string;
  role?: SpaceMcpSessionRole;
  agentId?: string | null;
};

export interface OwnedPendingCompletionDependencies {
  getSession: (sessionId: string) => Session | null;
  getTask: (taskId: string) => SpaceTask | null | Promise<SpaceTask | null>;
  policyContext?: SpaceMcpSessionPolicyContext;
  getSpaceAutonomyLevel?: (spaceId: string) => number | Promise<number>;
  getTaskManager: (
    spaceId: string
  ) => Pick<SpaceTaskManager, 'getTask' | 'reopenPendingCompletion' | 'updateTask'>;
  dispatchApproval: (
    spaceId: string,
    taskId: string,
    source: 'human' | 'agent',
    reason: string | null,
    guard: { expectedPendingCompletionGeneration: number }
  ) => Promise<unknown>;
  warn: (operationName: string, taskId: string, detail: string) => void;
  emitTaskUpdated: (spaceId: string, task: SpaceTask) => Promise<void>;
  audit: (
    operationName: string,
    session: Session,
    previousTask: SpaceTask,
    input: PendingCompletionInput
  ) => void;
}

export function resolveCompletionActor(
  caller: OperationCaller,
  getSession: OwnedPendingCompletionDependencies['getSession'],
  policyContext: SpaceMcpSessionPolicyContext
): Gate<CompletionActor> {
  if (caller.source !== 'mcp') return { value: { source: caller.source } };
  const session = caller.sessionId ? getSession(caller.sessionId) : null;
  const denied = reject(
    'pending_completion_denied',
    'Pending completion decisions require a Space agent session in the owning space'
  );
  if (!session) return denied;
  const policy = resolveSpaceMcpSessionPolicy(session, policyContext);
  const spaceId = resolveSessionSpaceId(session, policyContext, policy);
  if (!spaceId) return denied;
  const allowed = policy.role === 'long_term_agent';
  if (!allowed) return denied;
  const agentId =
    policy.role === 'long_term_agent' ? (session.metadata.promptProvenance?.agentId ?? null) : null;
  return { value: { source: 'mcp', session, spaceId, role: policy.role, agentId } };
}

export async function requireCompletionAutonomy(
  actor: CompletionActor,
  operationName: string,
  policyContext: SpaceMcpSessionPolicyContext,
  getSpaceAutonomyLevel: OwnedPendingCompletionDependencies['getSpaceAutonomyLevel']
): Promise<Gate<CompletionActor>> {
  if (actor.source !== 'mcp' || !actor.spaceId) {
    return { value: actor };
  }
  const spaceLevel = getSpaceAutonomyLevel ? await getSpaceAutonomyLevel(actor.spaceId) : 1;
  const agent = actor.agentId
    ? (policyContext.longHorizonAgentRepo?.getById(actor.agentId) ?? null)
    : null;
  if (!agent || agent.status !== 'active') {
    return reject(
      'pending_completion_denied',
      'Pending completion decisions require an active Space agent identity; the provenance agent is missing or inactive.'
    );
  }
  const agentLevel = agent.autonomyLevel ?? null;
  const effective = resolveEffectiveAutonomyLevel({ spaceLevel, agentLevel });
  const admission = decideAutonomyAdmission({
    toolName: operationName,
    level: effective.level,
    required: HUMAN_ONLY_AUTONOMY_LEVEL,
    agentLevel,
    spaceLevel,
  });
  return admission.action === 'allow'
    ? { value: actor }
    : reject('pending_completion_denied', admission.message);
}

export function requireCompletionTarget(
  task: SpaceTask | null,
  input: PendingCompletionInput,
  actor: CompletionActor
): Gate<SpaceTask> {
  if (!task) return reject('task_not_found', `Task not found: ${input.taskId}`);
  if (!task.spaceId)
    return reject(
      'pending_completion_unavailable',
      'Pending completion decisions require a Space-owned task'
    );
  if (actor.source === 'mcp' && task.spaceId !== actor.spaceId)
    return reject(
      'pending_completion_denied',
      `Task ${input.taskId} does not belong to this space.`
    );
  return task.status === 'review'
    ? { value: task }
    : reject(
        'task_not_in_review',
        `Task ${input.taskId} is not in 'review' status (current: ${task.status}).`
      );
}

export async function restageOrphanedCheckpoint(
  task: SpaceTask,
  getTaskManager: OwnedPendingCompletionDependencies['getTaskManager']
): Promise<SpaceTask> {
  if (task.pendingCheckpointType === 'task_completion') return task;
  const manager = getTaskManager(task.spaceId);
  await manager.updateTask(
    task.id,
    {
      pendingCheckpointType: 'task_completion',
      pendingCompletionSubmittedAt: task.pendingCompletionSubmittedAt ?? Date.now(),
    },
    {
      guardWrite: (current) =>
        current.status === 'review' && current.pendingCheckpointType === null
          ? undefined
          : `Task ${task.id} left the orphaned review state before it could be restaged`,
    }
  );
  return (await manager.getTask(task.id)) ?? task;
}

export async function loadCompletionTarget(
  input: PendingCompletionInput,
  actor: CompletionActor,
  getTask: OwnedPendingCompletionDependencies['getTask']
): Promise<Gate<SpaceTask>> {
  return requireCompletionTarget(await getTask(input.taskId), input, actor);
}

function resolveCompletionApprovalSource(actor: CompletionActor): 'human' | 'agent' {
  return actor.source === 'mcp' ? 'agent' : 'human';
}

function bindOwnedCompletion(
  operationName: string,
  previous: SpaceTask,
  actor: CompletionActor,
  getTaskManager: OwnedPendingCompletionDependencies['getTaskManager'],
  dispatchApproval: OwnedPendingCompletionDependencies['dispatchApproval'],
  warn: OwnedPendingCompletionDependencies['warn']
): PendingCompletionDependencies {
  const manager = getTaskManager(previous.spaceId);
  const guard = { expectedPendingCompletionGeneration: previous.pendingCompletionGeneration ?? 0 };
  const source = resolveCompletionApprovalSource(actor);
  return {
    getTask: (id) => manager.getTask(id),
    dispatchApproval: (id, reason) => dispatchApproval(previous.spaceId, id, source, reason, guard),
    reopenTask: (id, reason) => manager.reopenPendingCompletion(id, reason, guard),
    updateTask: (id, fields) => manager.updateTask(id, fields),
    warn: (taskId, detail) => warn(operationName, taskId, detail),
  };
}

async function notifyOwnedCompletion(
  operationName: string,
  actor: CompletionActor,
  previous: SpaceTask,
  input: PendingCompletionInput,
  task: SpaceTask,
  emitTaskUpdated: OwnedPendingCompletionDependencies['emitTaskUpdated'],
  audit: OwnedPendingCompletionDependencies['audit']
): Promise<void> {
  await emitTaskUpdated(task.spaceId, task).catch((error: unknown) =>
    log.warn('Failed to emit space.task.updated:', error)
  );
  if (actor.source === 'mcp' && actor.session) {
    try {
      audit(operationName, actor.session, previous, input);
    } catch {}
  }
}

export function createOwnedPendingCompletionOperations(
  dependencies: OwnedPendingCompletionDependencies
): OperationDefinition[] {
  const config = {
    ...dependencies,
    policyContext: dependencies.policyContext ?? {
      longHorizonAgentRepo: FAIL_CLOSED_LONG_HORIZON_AGENT_REPO,
    },
  };
  const build = (builder: ReturnType<SuperPipeFactory>) =>
    (builder as PipelineAPI)
      .input(['input', 'caller', 'operationName'])
      .pipe(resolveCompletionActor, ['caller', 'getSession', 'policyContext'], 'result:task')
      .pipe((actor: CompletionActor) => actor, 'task', 'actor')
      .pipe(
        requireCompletionAutonomy,
        ['actor', 'operationName', 'policyContext', 'getSpaceAutonomyLevel'],
        'result:task'
      )
      .pipe((actor: CompletionActor) => actor, 'task', 'actor')
      .pipe(loadCompletionTarget, ['input', 'actor', 'getTask'], 'result:task')
      .pipe(restageOrphanedCheckpoint, ['task', 'getTaskManager'], 'previous')
      .pipe(
        bindOwnedCompletion,
        ['operationName', 'previous', 'actor', 'getTaskManager', 'dispatchApproval', 'warn'],
        [
          'getTask:readOwnedTask',
          'dispatchApproval:dispatchOwnedApproval',
          'reopenTask',
          'updateTask',
          'warn:warnOwnedCompletion',
        ]
      )
      .pipe(normalizePendingCompletion, 'input', 'decision')
      .pipe(rejectPendingCompletion, ['decision', 'reopenTask', 'updateTask'], 'rejection')
      .pipe(dispatchPendingCompletion, [
        'decision',
        'dispatchOwnedApproval',
        'readOwnedTask',
        'updateTask',
        'warnOwnedCompletion',
      ])
      .pipe(readPendingCompletionResult, ['readOwnedTask', 'decision', 'rejection'], 'result:task')
      .pipe(notifyOwnedCompletion, [
        'operationName',
        'actor',
        'previous',
        'input',
        'task',
        'emitTaskUpdated',
        'audit',
      ])
      .endAsync('task') as (
      input: PendingCompletionInput,
      caller: OperationCaller,
      operationName: string
    ) => Promise<SpaceTask | DecisionRejection>;
  const approve = build(superpipe(config)('task.approve'));
  const rejectCompletion = build(superpipe(config)('task.reject'));
  const PendingCompletionResultSchema = TaskWithSpaceFieldsSchema.extend({
    pendingCheckpointType: z.literal('task_completion').nullable(),
    approvalSource: z.enum(['human', 'agent', 'auto_policy']).nullable(),
    approvalReason: z.string().nullable(),
    approvedAt: z.number().nullable(),
    postApprovalBlockedReason: z.string().nullable().optional(),
  });

  const DecisionInputSchema = z
    .object({ taskId: z.string().min(1), reason: z.string().nullable().optional() })
    .strict();

  const DecisionRejectionSchema = z.object({
    accepted: z.literal(false),
    reason: z.enum([
      'pending_completion_denied',
      'pending_completion_unavailable',
      'pending_completion_superseded',
      'task_not_found',
      'task_not_in_review',
    ]),
    detail: z.string(),
  });

  const DECISION_ADMISSION_DOC =
    'MCP requires a Space agent session in the owning space, and the caller needs the human-only autonomy level; otherwise it rejects { accepted: false, reason: "pending_completion_denied", detail }. It also rejects task_not_found, pending_completion_unavailable for a standalone task, task_not_in_review, and pending_completion_superseded when the checkpoint was refreshed or decided by someone else first.';

  const completionFailure = (error: unknown) => {
    if (!(error instanceof PendingCompletionSupersededError)) throw error;
    return reject('pending_completion_superseded', error.message).reason;
  };

  return [
    defineOperation({
      name: 'task.approve',
      description: `Approve a Space task awaiting completion review, moving it out of review and dispatching the post-approval work. ${DECISION_ADMISSION_DOC} The approval records who made it: approvalSource is agent for an MCP caller and human for an RPC or internal one. May return postApprovalBlockedReason when the approval committed but the post-approval work could not dispatch.`,
      inputSchema: DecisionInputSchema,
      resultSchema: z.union([PendingCompletionResultSchema, DecisionRejectionSchema]),
      execute: async (input, caller) => {
        try {
          return await approve({ ...input, approved: true }, caller, 'task.approve');
        } catch (error) {
          return completionFailure(error);
        }
      },
    }),
    defineOperation({
      name: 'task.reject',
      description: `Send a Space task awaiting completion review back to in_progress with an optional reason, so the worker can continue. ${DECISION_ADMISSION_DOC} A rejection records no provenance: approvalSource stays null.`,
      inputSchema: DecisionInputSchema,
      resultSchema: z.union([PendingCompletionResultSchema, DecisionRejectionSchema]),
      execute: async (input, caller) => {
        try {
          return await rejectCompletion({ ...input, approved: false }, caller, 'task.reject');
        } catch (error) {
          return completionFailure(error);
        }
      },
    }),
  ];
}
