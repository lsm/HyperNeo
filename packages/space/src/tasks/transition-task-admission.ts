import type { TaskMutationDenial } from './mutation-denial.ts';
import type { Session, SpaceTask } from '@hyperneo/shared';
import type { TaskCore } from '@hyperneo/shared/types/task-core';
import { z } from 'zod';
import { DirectTaskExecutionRepository } from '../../../daemon/src/storage/repositories/direct-task-execution-repository.ts';
import type { RunDbOp } from '../../../daemon/src/storage/db-gateway/db-op.ts';
import type { Database } from '../../../daemon/src/storage/sqlite-compat.ts';
import { transitionStandaloneTask } from '../../../daemon/src/storage/tasks/transition-task.ts';
import type { OperationCaller } from '../../../daemon/src/lib/operations/registry.ts';
import { TaskCoreSchema } from '../../../daemon/src/lib/tasks/get-operation.ts';
import type { StandaloneTaskStatus } from '../../../daemon/src/lib/tasks/standalone-lifecycle.ts';
import type { SpaceTaskManager } from './task-manager.ts';
import type { SpaceMcpSessionPolicyContext } from '../../../daemon/src/lib/session-resolution/space-mcp-session-policy.ts';
import { admitSpaceTaskMutation, resolveSpaceTaskOwner } from './metadata.ts';
import type { DirectFinalizationInput } from '../../../daemon/src/lib/tasks/finalize-direct-attempt.ts';
import type { DirectOutcomeAcknowledgement } from './direct-outcome-jobs.ts';

export const SpaceTransitionTaskInputSchema = z
  .object({
    taskId: z.string().min(1),
    status: TaskCoreSchema.shape.status,
    result: z.string().optional(),
    blockReason: z.literal('human_input_requested').optional(),
    reviewReason: z.string().optional(),
    expectedStatus: TaskCoreSchema.shape.status.optional(),
  })
  .strict();
export type SpaceTransitionTaskInput = z.infer<typeof SpaceTransitionTaskInputSchema>;
type In = SpaceTransitionTaskInput;
type Rejection =
  | 'unsupported_status'
  | 'direct_attempt_not_running'
  | 'invalid_transition'
  | 'result_requires_done'
  | 'block_reason_requires_blocked'
  | 'space_at_task_capacity';
type Result = TaskCore | Rejection | DirectOutcomeAcknowledgement | null;
export type Gate<T, R> = { value: T } | { reason: R };
export type OwnedTask = { spaceId: string; task: SpaceTask };
export type SpaceTransitionAdmissionDependencies = SpaceMcpSessionPolicyContext & {
  db: Database;
  getSession: (sessionId: string) => Session | null;
  getTaskManager: (spaceId: string) => Pick<SpaceTaskManager, 'getTask'>;
  runOp: RunDbOp;
  requestDirectOutcome?: (input: DirectFinalizationInput) => DirectOutcomeAcknowledgement;
};
type Deps = SpaceTransitionAdmissionDependencies;

export async function resolveOwner(input: In, deps: Deps): Promise<Gate<string, Result>> {
  const owner = resolveSpaceTaskOwner(deps.db, input.taskId);
  if (owner === null) return { reason: null };
  if (owner.kind !== 'standalone') return { value: owner.spaceId };
  if (input.blockReason !== undefined || input.reviewReason !== undefined)
    return { reason: 'unsupported_status' };
  const standalone = {
    taskId: input.taskId,
    status: input.status as StandaloneTaskStatus,
    result: input.result,
    expectedStatus: input.expectedStatus as StandaloneTaskStatus | undefined,
  };
  return { reason: await deps.runOp(transitionStandaloneTask, standalone) };
}
export function admitCaller(
  spaceId: string,
  caller: OperationCaller,
  deps: Deps
): Gate<string, TaskMutationDenial> {
  const admitted = admitSpaceTaskMutation({ kind: 'space', spaceId }, caller, deps);
  return 'reason' in admitted
    ? { reason: { accepted: false, reason: 'task_transition_denied' } }
    : { value: spaceId };
}
export function requireExpectedStatus(owned: OwnedTask, input: In): Gate<OwnedTask, Result> {
  return input.expectedStatus === undefined || owned.task.status === input.expectedStatus
    ? { value: owned }
    : { reason: 'invalid_transition' };
}
export async function loadTask(
  spaceId: string,
  input: In,
  deps: Deps
): Promise<Gate<OwnedTask, null>> {
  const task = await deps.getTaskManager(spaceId).getTask(input.taskId);
  return task ? { value: { spaceId, task } } : { reason: null };
}
export function routeActiveDirectAttempt<T extends OwnedTask>(
  owned: T,
  input: In,
  caller: OperationCaller,
  deps: Deps
): Gate<T, 'unsupported_status' | 'direct_attempt_not_running' | DirectOutcomeAcknowledgement> {
  const attempt = new DirectTaskExecutionRepository(deps.db).getActive(owned.task.id);
  if (!attempt) return { value: owned };
  const directStatus = input.status as DirectFinalizationInput['status'];
  const directStatuses: DirectFinalizationInput['status'][] =
    caller.source === 'rpc'
      ? ['done', 'blocked', 'cancelled', 'stopped', 'archived']
      : ['done', 'blocked', 'cancelled', 'stopped'];
  if (!directStatuses.includes(directStatus)) return { reason: 'unsupported_status' };
  if (
    attempt.phase !== 'running' ||
    owned.task.taskAgentSessionId !== attempt.sessionId ||
    !deps.requestDirectOutcome
  )
    return { reason: 'direct_attempt_not_running' };
  const options = {
    ...(input.result === undefined ? {} : { result: input.result }),
    ...(input.blockReason === undefined ? {} : { blockReason: input.blockReason }),
  };
  return {
    reason: deps.requestDirectOutcome({
      attemptId: attempt.id,
      sessionId: attempt.sessionId,
      generation: attempt.generation,
      status: directStatus,
      ...(Object.keys(options).length === 0 ? {} : { options }),
    }),
  };
}
