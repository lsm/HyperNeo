import type { TaskCore, TaskPriority } from '@hyperneo/shared/types/task-core';
import type { Database } from '../../../daemon/src/storage/sqlite-compat.ts';
import type { SQLiteValue } from '../../../daemon/src/storage/types.ts';
import { decodeTaskCoreRow } from '../../../daemon/src/storage/tasks/task-row.ts';

export interface EditStandaloneTaskInput {
  taskId: string;
  title?: string;
  description?: string;
  priority?: TaskPriority;
  labels?: string[];
  dependsOn?: string[];
}

interface TaskEditQuery {
  sql: string;
  values: SQLiteValue[];
}

function buildTaskEditQuery(input: EditStandaloneTaskInput, now: number): TaskEditQuery {
  const assignments: string[] = [];
  const values: SQLiteValue[] = [];
  for (const key of ['title', 'description', 'priority', 'labels', 'dependsOn'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    assignments.push(`${key === 'dependsOn' ? 'depends_on' : key} = ?`);
    values.push(
      key === 'labels' || key === 'dependsOn' ? JSON.stringify(value) : (value as string)
    );
  }
  if (assignments.length === 0) throw new Error('Task edit requires at least one field');
  assignments.push('updated_at = ?');
  values.push(now, input.taskId);
  return {
    sql: `UPDATE space_tasks SET ${assignments.join(', ')} WHERE id = ? AND space_id IS NULL RETURNING *`,
    values,
  };
}

function updateStandaloneTask(
  db: Database,
  query: TaskEditQuery
): { value: Record<string, unknown> } | { reason: null } {
  const row = db.prepare(query.sql).get(...query.values) as Record<string, unknown> | null;
  return row ? { value: row } : { reason: null };
}

export function applyStandaloneTaskEdit(
  db: Database,
  input: EditStandaloneTaskInput
): TaskCore | null {
  const written = updateStandaloneTask(db, buildTaskEditQuery(input, Date.now()));
  return 'reason' in written ? null : decodeTaskCoreRow(written.value);
}
