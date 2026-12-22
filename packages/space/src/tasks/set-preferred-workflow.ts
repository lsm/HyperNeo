import { TaskMutationDenialSchema, type TaskMutationDenial } from './mutation-denial.ts';
import type { Session, SpaceTask } from '@hyperneo/shared';
import type { TaskCore } from '@hyperneo/shared/types/task-core';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { Database } from '../../../daemon/src/storage/sqlite-compat.ts';
import { Logger } from '../../../daemon/src/lib/logger.ts';
import {
  defineOperation,
  type OperationCaller,
} from '../../../daemon/src/lib/operations/registry.ts';
import { TaskWithSpaceFieldsSchema } from '../../../daemon/src/lib/tasks/get-operation.ts';
import { type SpaceTaskManager, StaleTaskGuardError } from './task-manager.ts';
import type { SpaceWorkflowManager } from '../../../daemon/src/lib/workflows/workflow-manager.ts';
import type { SpaceMcpSessionPolicyContext } from '../../../daemon/src/lib/session-resolution/space-mcp-session-policy.ts';
import { admitSpaceTaskMutation, resolveSpaceTaskOwner } from './metadata.ts';

const log = new Logger('SetPreferredWorkflow');

export const SetPreferredWorkflowInputSchema = z
  .object({
    taskId: z.string().min(1),
    workflowId: z.string().min(1).nullable(),
  })
  .strict();
export type SetPreferredWorkflowInput = z.infer<typeof SetPreferredWorkflowInputSchema>;

export type SetPreferredWorkflowRejection =
  'workflow_locked' | 'workflow_not_found' | 'workflow_disabled';

type In = SetPreferredWorkflowInput;
type Result = TaskCore | SetPreferredWorkflowRejection | TaskMutationDenial | null;
type Gate<T> = { value: T } | { reason: Result };
type OwnedTask = { spaceId: string; task: SpaceTask };

export interface SetPreferredWorkflowDependencies extends SpaceMcpSessionPolicyContext {
  db: Database;
  getSession: (sessionId: string) => Session | null;
  getTaskManager: (spaceId: string) => Pick<SpaceTaskManager, 'getTask' | 'updateTask'>;
  getWorkflow: (workflowId: string) => ReturnType<SpaceWorkflowManager['getWorkflow']>;
  emitTaskUpdated: (spaceId: string, task: SpaceTask) => Promise<void>;
}
type Deps = SetPreferredWorkflowDependencies;

export function hasStarted(task: Pick<SpaceTask, 'workflowRunId' | 'startedAt'>): boolean {
  return !!task.workflowRunId || !!task.startedAt;
}

export function resolveOwner(input: In, deps: Deps): Gate<string> {
  const owner = resolveSpaceTaskOwner(deps.db, input.taskId);
  if (owner === null || owner.kind === 'standalone') return { reason: null };
  return { value: owner.spaceId };
}

export function admitCaller(spaceId: string, caller: OperationCaller, deps: Deps): Gate<string> {
  const admission = admitSpaceTaskMutation({ kind: 'space', spaceId }, caller, deps);
  return 'reason' in admission
    ? { reason: { accepted: false, reason: 'task_workflow_selection_denied' } }
    : { value: spaceId };
}

export async function loadTask(spaceId: string, input: In, deps: Deps): Promise<Gate<OwnedTask>> {
  const task = await deps.getTaskManager(spaceId).getTask(input.taskId);
  return task ? { value: { spaceId, task } } : { reason: null };
}

export function shortCircuitUnchanged(owned: OwnedTask, input: In): Gate<OwnedTask> {
  return (owned.task.preferredWorkflowId ?? null) === input.workflowId
    ? { reason: owned.task }
    : { value: owned };
}

export function requireUnstarted(owned: OwnedTask): Gate<OwnedTask> {
  return hasStarted(owned.task) ? { reason: 'workflow_locked' } : { value: owned };
}

export function validateWorkflowSelection(
  workflowId: string | null,
  spaceId: string,
  deps: Pick<Deps, 'getWorkflow'>
): SetPreferredWorkflowRejection | undefined {
  if (workflowId === null) return undefined;
  const workflow = deps.getWorkflow(workflowId);
  if (!workflow || workflow.spaceId !== spaceId) return 'workflow_not_found';
  if (workflow.disabled) return 'workflow_disabled';
  return undefined;
}

export function requireSelectableWorkflow(
  owned: OwnedTask,
  input: In,
  deps: Deps
): Gate<OwnedTask> {
  const rejection = validateWorkflowSelection(input.workflowId, owned.spaceId, deps);
  return rejection ? { reason: rejection } : { value: owned };
}

export async function writeSelection(owned: OwnedTask, input: In, deps: Deps): Promise<Result> {
  const { spaceId } = owned;
  let guardRejection: SetPreferredWorkflowRejection | undefined;
  try {
    const updated = await deps.getTaskManager(spaceId).updateTask(
      input.taskId,
      { preferredWorkflowId: input.workflowId, workflowModelOverrides: null },
      {
        guardWrite: (current) => {
          if (hasStarted(current)) {
            guardRejection = 'workflow_locked';
            return 'task_started';
          }
          guardRejection = validateWorkflowSelection(input.workflowId, spaceId, deps);
          return guardRejection;
        },
      }
    );
    await deps
      .emitTaskUpdated(spaceId, updated)
      .catch((error: unknown) => log.warn('Failed to emit space.task.updated:', error));
    return updated;
  } catch (error) {
    if (error instanceof StaleTaskGuardError) return guardRejection ?? 'workflow_locked';
    throw error;
  }
}

const SET_PREFERRED_WORKFLOW_DESCRIPTION =
  'Choose which Space workflow a task will run when it next starts, or clear the selection with a null workflowId. Changing the selection also clears the task workflowModelOverrides, because per-node overrides are keyed to the workflow they were authored against and would otherwise silently re-attach wherever node and agent keys happen to overlap. The selection is locked once the task starts: a task with a workflowRunId or a startedAt rejects with workflow_locked, and the write is guarded on that condition so a start racing the write loses rather than landing after execution began. Re-sending the selection a task already carries succeeds without a write, so retries are safe. Returns the updated core task data, null for an absent or standalone task, { accepted: false, reason: "task_workflow_selection_denied" } when the calling MCP session is not active in the owning Space, workflow_not_found when the id names no workflow in the owning Space, workflow_disabled when it names a disabled one, and workflow_locked when the task has already started.';

export function createSetPreferredWorkflowOperation(deps: Deps) {
  const setPreferredWorkflow = (superpipe({ deps })('task.preferredWorkflow.set') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(resolveOwner, ['input', 'deps'], 'result:outcome')
    .pipe(admitCaller, ['outcome', 'caller', 'deps'], 'result:outcome')
    .pipe(loadTask, ['outcome', 'input', 'deps'], 'result:outcome')
    .pipe(shortCircuitUnchanged, ['outcome', 'input'], 'result:outcome')
    .pipe(requireUnstarted, 'outcome', 'result:outcome')
    .pipe(requireSelectableWorkflow, ['outcome', 'input', 'deps'], 'result:outcome')
    .pipe(writeSelection, ['outcome', 'input', 'deps'], 'outcome')
    .endAsync('outcome') as (input: In, caller: OperationCaller) => Promise<Result>;

  return defineOperation({
    name: 'task.preferredWorkflow.set',
    description: SET_PREFERRED_WORKFLOW_DESCRIPTION,
    inputSchema: SetPreferredWorkflowInputSchema,
    resultSchema: z.union([
      TaskMutationDenialSchema,
      TaskWithSpaceFieldsSchema.nullable(),
      z.enum(['workflow_locked', 'workflow_not_found', 'workflow_disabled']),
    ]),
    execute: (input, caller) => setPreferredWorkflow(input, caller),
  });
}
