import type { TaskCore } from '@hyperneo/shared/types/task-core';
import superpipe, { type PipelineAPI } from 'superpipe';
import {
  planStandaloneTaskTransition,
  type StandaloneTaskTransitionInput,
  type StandaloneTaskLifecyclePatch,
} from '../tasks/standalone-lifecycle.ts';
import { defineDbOp } from '../../../daemon/src/storage/db-gateway/db-op.ts';
import type { Database } from '../../../daemon/src/storage/sqlite-compat.ts';
import { decodeTaskCoreRow } from '../../../daemon/src/storage/tasks/task-row.ts';

type Rejection = Extract<ReturnType<typeof planStandaloneTaskTransition>, string>;
export interface TransitionStandaloneTaskInput extends StandaloneTaskTransitionInput {
  taskId: string;
}

function selectStandaloneTask(
  db: Database,
  input: TransitionStandaloneTaskInput
): { value: TaskCore } | { reason: null } {
  const row = db
    .prepare('SELECT * FROM space_tasks WHERE id = ? AND space_id IS NULL')
    .get(input.taskId) as Record<string, unknown> | null;
  return row ? { value: decodeTaskCoreRow(row) } : { reason: null };
}

export function requireExpectedStandaloneStatus(
  task: TaskCore,
  input: TransitionStandaloneTaskInput
): { value: TaskCore } | { reason: Rejection } {
  return input.expectedStatus === undefined || task.status === input.expectedStatus
    ? { value: task }
    : { reason: 'invalid_transition' };
}

export function decidePersistedTaskTransition(
  task: TaskCore,
  input: StandaloneTaskTransitionInput,
  now: number
): { value: StandaloneTaskLifecyclePatch } | { reason: Rejection } {
  const decision = planStandaloneTaskTransition(task, input, now);
  return typeof decision === 'string' ? { reason: decision } : { value: decision };
}

function writeTaskTransition(
  db: Database,
  input: TransitionStandaloneTaskInput,
  patch: StandaloneTaskLifecyclePatch
): TaskCore {
  const row = db
    .prepare(`UPDATE space_tasks SET status = ?, started_at = ?, completed_at = ?,
    archived_at = ?, result = ?, updated_at = ? WHERE id = ? AND space_id IS NULL RETURNING *`)
    .get(
      patch.status,
      patch.startedAt,
      patch.completedAt,
      patch.archivedAt,
      patch.result,
      patch.updatedAt,
      input.taskId
    ) as Record<string, unknown> | null;
  if (!row) throw new Error('Standalone task disappeared during transition');
  return decodeTaskCoreRow(row);
}

const persistTaskTransition = (superpipe({})('persist-standalone-task-transition') as PipelineAPI)
  .input(['db', 'input'])
  .pipe(selectStandaloneTask, ['db', 'input'], 'result:transition')
  .pipe(requireExpectedStandaloneStatus, ['transition', 'input'], 'result:transition')
  .pipe(Date.now, undefined, 'now')
  .pipe(decidePersistedTaskTransition, ['transition', 'input', 'now'], 'result:transition')
  .pipe(writeTaskTransition, ['db', 'input', 'transition'], 'transition')
  .end('transition') as (
  db: Database,
  input: TransitionStandaloneTaskInput
) => TaskCore | Rejection | null;

export const transitionStandaloneTask = defineDbOp<
  TransitionStandaloneTaskInput,
  TaskCore | Rejection | null
>({
  name: 'tasks.transitionStandalone',
  mode: 'write',
  run: (db, input, changes) => {
    const result = persistTaskTransition(db, input);
    if (result !== null && typeof result !== 'string') changes.notifyChange('space_tasks');
    return result;
  },
});
