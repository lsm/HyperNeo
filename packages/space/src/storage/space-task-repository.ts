import { spaceTaskLaneFor } from '../../../daemon/src/storage/db-gateway/db-gateway.ts';
import { defineRepositoryOp } from '../../../daemon/src/storage/db-gateway/db-op.ts';
import { decodeTaskCoreRow } from '../../../daemon/src/storage/tasks/task-row.ts';
import type { Database as BunDatabase } from '../../../daemon/src/storage/sqlite-compat.ts';
import { generateUUID, isRateOrUsageLimited } from '@hyperneo/shared';
import type {
  SpaceTask,
  SpaceTaskStatus,
  InternalCreateSpaceTaskParams,
  InternalUpdateSpaceTaskParams,
} from '@hyperneo/shared';
import type { TaskRestriction } from '@hyperneo/shared/types/neo';
import type { ReactiveDatabase } from '../../../daemon/src/storage/reactive-database.ts';
import type { SQLiteValue } from '../../../daemon/src/storage/types.ts';

export class SpaceTaskRepository {
  constructor(
    private db: BunDatabase,
    private reactiveDb?: ReactiveDatabase
  ) {}

  private hasTaskWithoutSpace(id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM space_tasks WHERE id = ? AND space_id IS NULL').get(id);
  }

  private hasMessageSearchIndex(): boolean {
    try {
      const row = this.db
        .prepare(`SELECT name FROM sqlite_master WHERE name = 'message_search_content'`)
        .get();
      return !!row;
    } catch {
      return false;
    }
  }

  private tableExists(tableName: string): boolean {
    try {
      const row = this.db.prepare(`SELECT name FROM sqlite_master WHERE name = ?`).get(tableName);
      return !!row;
    } catch {
      return false;
    }
  }

  private upsertTaskSearchRow(taskId: string): void {
    if (!this.hasMessageSearchIndex()) return;
    const row = this.db
      .prepare(
        `SELECT id, space_id, task_number, title, description, updated_at
				 FROM space_tasks WHERE id = ?`
      )
      .get(taskId) as
      | {
          id: string;
          space_id: string;
          task_number: number;
          title: string;
          description: string;
          updated_at: number;
        }
      | undefined;
    this.deleteTaskSearchRow(taskId);
    if (!row) return;
    const body = `${row.title} ${row.description}`.trim();
    if (!body) return;
    this.db
      .prepare(
        `INSERT INTO message_search_content (
					kind, source_id, task_id, space_id, task_number, title, body, timestamp
				) VALUES ('task', ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(row.id, row.id, row.space_id, row.task_number, row.title, body, row.updated_at);
  }

  private deleteTaskSearchRow(taskId: string): void {
    if (!this.hasMessageSearchIndex()) return;
    this.db
      .prepare(`DELETE FROM message_search_content WHERE kind = 'task' AND source_id = ?`)
      .run(taskId);
  }

  private deleteTaskMessageSearchRows(taskId: string): void {
    if (!this.hasMessageSearchIndex()) return;
    this.db.prepare(`DELETE FROM message_search_content WHERE task_id = ?`).run(taskId);
    if (this.tableExists('message_search_pending')) {
      this.db
        .prepare(
          `DELETE FROM message_search_pending
           WHERE message_id IN (SELECT id FROM sdk_messages WHERE task_id = ?)`
        )
        .run(taskId);
    }
  }

  private deleteTaskMessageRows(taskId: string): void {
    if (!this.hasMessageSearchIndex()) return;
    this.db
      .prepare(`DELETE FROM message_search_content WHERE kind = 'message' AND task_id = ?`)
      .run(taskId);
  }

  private archiveTerminalTaskWorkerSessions(taskId: string): void {
    if (!this.tableExists('sessions')) return;
    const rows = this.db
      .prepare(
        `SELECT DISTINCT s.id
         FROM sessions s
         LEFT JOIN space_tasks t ON t.id = ?
         WHERE s.status != 'archived'
           AND COALESCE(s.type, 'worker') NOT IN ('room_chat', 'space_chat', 'spaces_global')
           AND (
             s.task_id = ?
             OR s.id = t.task_agent_session_id
             OR s.id LIKE ('space:%:task:' || ? || ':%')
           )`
      )
      .all(taskId, taskId, taskId) as Array<{ id: string }>;
    if (rows.length === 0) return;

    const archivedAt = new Date().toISOString();
    const updateSession = this.db.prepare(
      `UPDATE sessions
       SET status = 'archived',
           archived_at = COALESCE(archived_at, ?)
       WHERE id = ?`
    );
    const deleteSearchRows = this.hasMessageSearchIndex()
      ? this.db.prepare(
          `DELETE FROM message_search_content WHERE kind = 'message' AND session_id = ?`
        )
      : null;
    const tx = this.db.transaction((sessionIds: string[]) => {
      for (const sessionId of sessionIds) {
        updateSession.run(archivedAt, sessionId);
        deleteSearchRows?.run(sessionId);
      }
    });
    tx(rows.map((row) => row.id));
  }

  private deleteExpiredTerminalTaskMessageRows(taskId: string): void {
    if (!this.hasMessageSearchIndex()) return;
    this.db
      .prepare(
        `DELETE FROM message_search_content
				 WHERE kind = 'message'
				   AND task_id = ?
				   AND EXISTS (
					 SELECT 1
					 FROM space_tasks st
					 WHERE st.id = message_search_content.task_id
					   AND st.status IN ('done', 'cancelled', 'completed')
					   AND COALESCE(st.completed_at, st.updated_at, 0) < unixepoch('now', '-30 days') * 1000
				   )`
      )
      .run(taskId);
  }

  createTask(params: InternalCreateSpaceTaskParams): SpaceTask {
    return this.createTaskWithId(generateUUID(), params);
  }

  createTaskWithId(id: string, params: InternalCreateSpaceTaskParams): SpaceTask {
    const now = Date.now();

    const insertTx = this.db.transaction(() => {
      const nextNumber = (
        this.db
          .prepare(
            `SELECT COALESCE(MAX(task_number), 0) + 1 AS next FROM space_tasks WHERE space_id = ?`
          )
          .get(params.spaceId) as { next: number }
      ).next;

      const initialStatus = params.status ?? 'open';
      this.db
        .prepare(
          `INSERT INTO space_tasks (id, space_id, task_number, title, description, status, priority, labels, workflow_run_id, preferred_workflow_id, created_by_task_id, goal_id, evolution_scope_id, workspace_path, depends_on, task_agent_session_id, created_by, created_by_session, created_by_task_schedule_id, created_at, updated_at, terminal_generation)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          params.spaceId,
          nextNumber,
          params.title,
          params.description ?? '',
          initialStatus,
          params.priority ?? 'normal',
          JSON.stringify(params.labels ?? []),
          params.workflowRunId ?? null,
          params.preferredWorkflowId ?? null,
          params.createdByTaskId ?? null,
          params.goalId ?? null,
          params.evolutionScopeId ?? null,
          params.workspacePath ?? null,
          JSON.stringify(params.dependsOn ?? []),
          params.taskAgentSessionId ?? null,
          params.createdBy ?? null,
          params.createdBySession ?? null,
          params.createdByTaskScheduleId ?? null,
          now,
          now,
          isTerminalStatus(initialStatus) ? 1 : 0
        );
      this.upsertTaskSearchRow(id);
    }, 'immediate');

    insertTx();
    this.reactiveDb?.notifyChange('space_tasks');

    return this.getTask(id)!;
  }

  getTask(id: string): SpaceTask | null {
    const stmt = this.db.prepare(`SELECT * FROM space_tasks WHERE space_id IS NOT NULL AND id = ?`);
    const row = stmt.get(id) as Record<string, unknown> | undefined;

    if (!row) return null;
    return this.rowToSpaceTask(row);
  }

  getTasksByIds(ids: string[]): SpaceTask[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(', ');
    const rows = this.db
      .prepare(`SELECT * FROM space_tasks WHERE space_id IS NOT NULL AND id IN (${placeholders})`)
      .all(...ids) as Record<string, unknown>[];
    return rows.map((row) => this.rowToSpaceTask(row));
  }

  listBySpace(spaceId: string, includeArchived = false, limit?: number, offset = 0): SpaceTask[] {
    let query = `SELECT * FROM space_tasks WHERE space_id = ?`;
    if (!includeArchived) {
      query += ` AND status != 'archived'`;
    }
    query += ` ORDER BY updated_at DESC, id DESC`;
    if (limit && limit > 0) {
      query += ` LIMIT ? OFFSET ?`;
      const stmt = this.db.prepare(query);
      const rows = stmt.all(spaceId, limit, offset) as Record<string, unknown>[];
      return rows.map((r) => this.rowToSpaceTask(r));
    }
    const stmt = this.db.prepare(query);
    const rows = stmt.all(spaceId) as Record<string, unknown>[];
    return rows.map((r) => this.rowToSpaceTask(r));
  }

  listByGoal(
    spaceId: string,
    goalId: string,
    params: {
      status?: SpaceTaskStatus;
      limit?: number;
      before?: number;
      beforeId?: string;
    } = {}
  ): { tasks: SpaceTask[]; total: number; hasMore: boolean } {
    const limit = Math.max(1, Math.min(100, Math.trunc(params.limit ?? 20)));
    const cursorId =
      typeof params.beforeId === 'string' && params.beforeId.length > 0 ? params.beforeId : null;
    const scopeWhere: string[] = [`goal_id = ?`, `space_id = ?`];
    const scopeBind: SQLiteValue[] = [goalId, spaceId];
    if (params.status) {
      scopeWhere.push(`status = ?`);
      scopeBind.push(params.status);
    } else {
      scopeWhere.push(`status != 'archived'`);
    }
    const countRow = this.db
      .prepare(`SELECT COUNT(*) as count FROM space_tasks WHERE ${scopeWhere.join(' AND ')}`)
      .get(...scopeBind) as { count: number } | undefined;
    const total = countRow?.count ?? 0;
    const pageWhere = [...scopeWhere];
    const pageBind = [...scopeBind];
    if (params.before !== undefined) {
      if (cursorId) {
        pageWhere.push(`(created_at < ? OR (created_at = ? AND id < ?))`);
        pageBind.push(params.before, params.before, cursorId);
      } else {
        pageWhere.push(`created_at < ?`);
        pageBind.push(params.before);
      }
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM space_tasks WHERE ${pageWhere.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`
      )
      .all(...pageBind, limit + 1) as Record<string, unknown>[];
    const hasMore = rows.length > limit;
    const tasks = rows.slice(0, limit).map((r) => this.rowToSpaceTask(r));
    return { tasks, total, hasMore };
  }

  hasApprovedTaskForWorkflow(workflowId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1
         FROM space_tasks t
         JOIN space_workflow_runs r ON r.id = t.workflow_run_id
         WHERE r.workflow_id = ? AND t.status = 'approved'
         LIMIT 1`
      )
      .get(workflowId);
    return row !== undefined && row !== null;
  }

  listByWorkflowRun(workflowRunId: string): SpaceTask[] {
    const stmt = this.db.prepare(
      `SELECT * FROM space_tasks WHERE space_id IS NOT NULL AND workflow_run_id = ? AND status != 'archived' ORDER BY created_at ASC`
    );
    const rows = stmt.all(workflowRunId) as Record<string, unknown>[];
    return rows.map((r) => this.rowToSpaceTask(r));
  }

  listByWorkflowRunIncludingArchived(workflowRunId: string): SpaceTask[] {
    const stmt = this.db.prepare(
      `SELECT * FROM space_tasks WHERE space_id IS NOT NULL AND workflow_run_id = ? ORDER BY created_at ASC`
    );
    const rows = stmt.all(workflowRunId) as Record<string, unknown>[];
    return rows.map((r) => this.rowToSpaceTask(r));
  }

  listByWorkflowRunIdsIncludingArchived(workflowRunIds: string[]): SpaceTask[] {
    if (workflowRunIds.length === 0) return [];
    const placeholders = workflowRunIds.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT * FROM space_tasks WHERE space_id IS NOT NULL AND workflow_run_id IN (${placeholders}) ORDER BY created_at ASC`
      )
      .all(...workflowRunIds) as Record<string, unknown>[];
    return rows.map((row) => this.rowToSpaceTask(row));
  }

  listStandaloneBySpace(spaceId: string, includeArchived = false): SpaceTask[] {
    let query = `SELECT * FROM space_tasks WHERE space_id = ? AND workflow_run_id IS NULL`;
    if (!includeArchived) {
      query += ` AND status != 'archived'`;
    }
    query += ` ORDER BY updated_at DESC`;

    const stmt = this.db.prepare(query);
    const rows = stmt.all(spaceId) as Record<string, unknown>[];
    return rows.map((r) => this.rowToSpaceTask(r));
  }

  listByStatus(spaceId: string, status: SpaceTaskStatus, limit?: number, offset = 0): SpaceTask[] {
    let query = `SELECT * FROM space_tasks WHERE space_id = ? AND status = ? ORDER BY updated_at DESC, id DESC`;
    if (limit && limit > 0) {
      query += ` LIMIT ? OFFSET ?`;
      const stmt = this.db.prepare(query);
      const rows = stmt.all(spaceId, status, limit, offset) as Record<string, unknown>[];
      return rows.map((r) => this.rowToSpaceTask(r));
    }
    const stmt = this.db.prepare(query);
    const rows = stmt.all(spaceId, status) as Record<string, unknown>[];
    return rows.map((r) => this.rowToSpaceTask(r));
  }

  listRateLimitedBySpace(spaceId: string): SpaceTask[] {
    const stmt = this.db.prepare(
      `SELECT * FROM space_tasks WHERE space_id = ? AND status IN ('rate_limited', 'usage_limited') ORDER BY updated_at DESC, id DESC`
    );
    const rows = stmt.all(spaceId) as Record<string, unknown>[];
    return rows.map((r) => this.rowToSpaceTask(r));
  }

  countByStatuses(spaceId: string, statuses: readonly SpaceTaskStatus[]): number {
    if (statuses.length === 0) return 0;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) as count FROM space_tasks WHERE space_id = ? AND status IN (${statuses.map(() => '?').join(', ')})`
      )
      .get(spaceId, ...statuses) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  countBySpace(spaceId: string, status?: SpaceTaskStatus, includeArchived = false): number {
    let query = `SELECT COUNT(*) as count FROM space_tasks WHERE space_id = ?`;
    const params: SQLiteValue[] = [spaceId];
    if (!includeArchived && status !== 'archived') {
      query += ` AND status != 'archived'`;
    }
    if (status) {
      query += ` AND status = ?`;
      params.push(status);
    }
    const stmt = this.db.prepare(query);
    const row = stmt.get(...params) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  getLifecycleGeneration(id: string): number | null {
    const row = this.db
      .prepare('SELECT lifecycle_generation AS generation FROM space_tasks WHERE id = ?')
      .get(id) as { generation: number } | null;
    return row?.generation ?? null;
  }

  updateTask(
    id: string,
    params: InternalUpdateSpaceTaskParams,
    expectedStatus?: SpaceTaskStatus,
    expectedPendingCompletionGeneration?: number,
    expectedPostApprovalSessionId?: string | null,
    expectedWorkflowRunId?: string | null,
    expectedApprovedAt?: number | null
  ): SpaceTask | null {
    if (this.hasTaskWithoutSpace(id)) return null;
    const fields: string[] = [];
    const values: SQLiteValue[] = [];

    if (params.title !== undefined) {
      fields.push('title = ?');
      values.push(params.title);
    }
    if (params.description !== undefined) {
      fields.push('description = ?');
      values.push(params.description);
    }
    if (params.status !== undefined) {
      fields.push('status = ?');
      values.push(params.status);

      if (params.status === 'in_progress') {
        fields.push('started_at = ?');
        values.push(Date.now());
        if (params.completedAt === undefined) {
          fields.push('completed_at = ?');
          values.push(null);
        }
      } else if (params.status === 'open') {
        if (params.completedAt === undefined) {
          fields.push('completed_at = ?');
          values.push(null);
        }
      } else if (
        params.status === 'done' ||
        params.status === 'blocked' ||
        params.status === 'cancelled'
      ) {
        if (params.completedAt === undefined) {
          fields.push('completed_at = ?');
          values.push(Date.now());
        }
      } else if (params.status === 'archived') {
        fields.push('archived_at = ?');
        values.push(Date.now());
      }
      if (isTerminalStatus(params.status)) {
        fields.push(
          `terminal_generation = terminal_generation + CASE WHEN status = ? THEN 0 ELSE 1 END`
        );
        values.push(params.status);
      }
    }
    if (params.priority !== undefined) {
      fields.push('priority = ?');
      values.push(params.priority);
    }
    if (params.labels !== undefined) {
      fields.push('labels = ?');
      values.push(JSON.stringify(params.labels));
    }
    if (params.workflowRunId !== undefined) {
      fields.push('workflow_run_id = ?');
      values.push(params.workflowRunId ?? null);
    }
    if (params.preferredWorkflowId !== undefined) {
      fields.push('preferred_workflow_id = ?');
      values.push(params.preferredWorkflowId ?? null);
    }
    if (params.goalId !== undefined) {
      fields.push('goal_id = ?');
      values.push(params.goalId ?? null);
    }
    if (params.evolutionScopeId !== undefined) {
      fields.push('evolution_scope_id = ?');
      values.push(params.evolutionScopeId ?? null);
    }
    if (params.workspacePath !== undefined) {
      fields.push('workspace_path = ?');
      values.push(params.workspacePath ?? null);
    }
    if (params.workflowModelOverrides !== undefined) {
      fields.push('workflow_model_overrides = ?');
      values.push(
        params.workflowModelOverrides ? JSON.stringify(params.workflowModelOverrides) : null
      );
    }
    if (params.createdByTaskId !== undefined) {
      fields.push('created_by_task_id = ?');
      values.push(params.createdByTaskId ?? null);
    }
    if (params.result !== undefined) {
      fields.push('result = ?');
      values.push(params.result ?? null);
    }
    if (params.dependsOn !== undefined) {
      fields.push('depends_on = ?');
      values.push(JSON.stringify(params.dependsOn));
    }
    if (params.activeSession !== undefined) {
      fields.push('active_session = ?');
      values.push(params.activeSession ?? null);
    }
    if (
      params.activeSession === undefined &&
      (params.status === 'done' ||
        params.status === 'blocked' ||
        params.status === 'cancelled' ||
        params.status === 'archived')
    ) {
      fields.push('active_session = ?');
      values.push(null);
    }
    if (
      params.restrictions === undefined &&
      params.status !== undefined &&
      !isRateOrUsageLimited(params.status)
    ) {
      fields.push('restrictions = ?');
      values.push(null);
    }
    if (params.taskAgentSessionId !== undefined) {
      fields.push('task_agent_session_id = ?');
      values.push(params.taskAgentSessionId ?? null);
    }
    if (params.startedAt !== undefined) {
      fields.push('started_at = ?');
      values.push(params.startedAt ?? null);
    }
    if (params.completedAt !== undefined) {
      fields.push('completed_at = ?');
      values.push(params.completedAt ?? null);
    }
    if (params.archivedAt !== undefined) {
      fields.push('archived_at = ?');
      values.push(params.archivedAt ?? null);
    }
    if (params.blockReason !== undefined) {
      fields.push('block_reason = ?');
      values.push(params.blockReason ?? null);
    }
    if (params.approvalSource !== undefined) {
      fields.push('approval_source = ?');
      values.push(params.approvalSource ?? null);
    }
    if (params.approvalReason !== undefined) {
      fields.push('approval_reason = ?');
      values.push(params.approvalReason ?? null);
    }
    if (params.approvedAt !== undefined) {
      fields.push('approved_at = ?');
      values.push(params.approvedAt ?? null);
    }
    if (params.pendingCheckpointType !== undefined) {
      fields.push('pending_checkpoint_type = ?');
      values.push(params.pendingCheckpointType ?? null);
    }
    if (params.pendingCompletionSubmittedByNodeId !== undefined) {
      fields.push('pending_completion_submitted_by_node_id = ?');
      values.push(params.pendingCompletionSubmittedByNodeId ?? null);
    }
    if (params.pendingCompletionSubmittedAt !== undefined) {
      fields.push('pending_completion_submitted_at = ?');
      values.push(params.pendingCompletionSubmittedAt ?? null);
    }
    if (params.pendingCompletionReason !== undefined) {
      fields.push('pending_completion_reason = ?');
      values.push(params.pendingCompletionReason ?? null);
    }
    if (params.reportedStatus !== undefined) {
      fields.push('reported_status = ?');
      values.push(params.reportedStatus ?? null);
    }
    if (params.reportedSummary !== undefined) {
      fields.push('reported_summary = ?');
      values.push(params.reportedSummary ?? null);
    }
    if (params.postApprovalSessionId !== undefined) {
      fields.push('post_approval_session_id = ?');
      values.push(params.postApprovalSessionId ?? null);
    }
    if (params.postApprovalStartedAt !== undefined) {
      fields.push('post_approval_started_at = ?');
      values.push(params.postApprovalStartedAt ?? null);
    }
    if (params.postApprovalBlockedReason !== undefined) {
      fields.push('post_approval_blocked_reason = ?');
      values.push(params.postApprovalBlockedReason ?? null);
    }
    if (params.postApprovalSourceNodeId !== undefined) {
      fields.push('post_approval_source_node_id = ?');
      values.push(params.postApprovalSourceNodeId ?? null);
    }
    if (params.restrictions !== undefined) {
      fields.push('restrictions = ?');
      values.push(params.restrictions ? JSON.stringify(params.restrictions) : null);
    }

    if (params.status === 'review' && params.pendingCheckpointType === 'task_completion') {
      fields.push('pending_completion_generation = pending_completion_generation + 1');
    }

    if (fields.length > 0) {
      fields.push('updated_at = ?');
      values.push(Date.now());
      values.push(id);
      if (expectedStatus !== undefined) values.push(expectedStatus);
      const completionGuard =
        expectedPendingCompletionGeneration === undefined
          ? ''
          : " AND status = 'review' AND pending_checkpoint_type = 'task_completion' AND pending_completion_generation = ?";
      if (expectedPendingCompletionGeneration !== undefined)
        values.push(expectedPendingCompletionGeneration);
      const postApprovalGuard =
        expectedPostApprovalSessionId === undefined
          ? ''
          : ' AND ((? IS NULL AND post_approval_session_id IS NULL) OR post_approval_session_id = ?)';
      if (expectedPostApprovalSessionId !== undefined)
        values.push(expectedPostApprovalSessionId, expectedPostApprovalSessionId);
      const workflowRunGuard =
        expectedWorkflowRunId === undefined ? '' : ' AND workflow_run_id IS ?';
      if (expectedWorkflowRunId !== undefined) values.push(expectedWorkflowRunId);
      const approvedAtGuard = expectedApprovedAt === undefined ? '' : ' AND approved_at IS ?';
      if (expectedApprovedAt !== undefined) values.push(expectedApprovedAt);
      const stmt = this.db.prepare(
        `UPDATE space_tasks SET ${fields.join(', ')} WHERE space_id IS NOT NULL AND id = ?${expectedStatus === undefined ? '' : ' AND status = ?'}${completionGuard}${postApprovalGuard}${workflowRunGuard}${approvedAtGuard}`
      );
      const written = this.db.transaction(() => {
        const result = stmt.run(...values);
        if (
          (expectedStatus !== undefined ||
            expectedPendingCompletionGeneration !== undefined ||
            expectedPostApprovalSessionId !== undefined ||
            expectedWorkflowRunId !== undefined ||
            expectedApprovedAt !== undefined) &&
          result.changes === 0
        )
          return false;
        this.upsertTaskSearchRow(id);
        if (params.status === 'archived') {
          this.deleteTaskMessageRows(id);
        } else if (params.status !== undefined || params.completedAt !== undefined) {
          this.deleteExpiredTerminalTaskMessageRows(id);
        }
        if (
          params.status === 'done' ||
          params.status === 'cancelled' ||
          params.status === 'archived'
        ) {
          this.archiveTerminalTaskWorkerSessions(id);
        }
        return true;
      }, 'immediate')();
      if (!written) return null;

      this.reactiveDb?.notifyChange('space_tasks');
    }

    return this.getTask(id);
  }

  casStatus(
    taskId: string,
    expected: SpaceTaskStatus | readonly SpaceTaskStatus[],
    next: SpaceTaskStatus
  ): 'won' | 'superseded' {
    const expectedStatuses = Array.isArray(expected) ? [...expected] : [expected];
    if (expectedStatuses.length === 0) return 'superseded';
    const placeholders = expectedStatuses.map(() => '?').join(', ');
    const sets = ['status = ?'];
    const values: SQLiteValue[] = [next];
    if (isTerminalStatus(next)) {
      sets.push(
        `terminal_generation = terminal_generation + CASE WHEN status = ? THEN 0 ELSE 1 END`
      );
      values.push(next);
    }
    const result = this.db
      .prepare(
        `UPDATE space_tasks SET ${sets.join(', ')} WHERE space_id IS NOT NULL AND id = ? AND status IN (${placeholders})`
      )
      .run(...values, taskId, ...expectedStatuses);
    return result.changes > 0 ? 'won' : 'superseded';
  }

  casStatusWithPayload(
    taskId: string,
    expected: SpaceTaskStatus | readonly SpaceTaskStatus[],
    next: SpaceTaskStatus,
    payload: { restrictions: TaskRestriction | null }
  ): 'won' | 'superseded' {
    const expectedStatuses = Array.isArray(expected) ? [...expected] : [expected];
    if (expectedStatuses.length === 0) return 'superseded';
    const placeholders = expectedStatuses.map(() => '?').join(', ');
    const now = Date.now();
    const sets = ['status = ?', 'restrictions = ?', 'updated_at = ?'];
    const values: SQLiteValue[] = [
      next,
      payload.restrictions ? JSON.stringify(payload.restrictions) : null,
      now,
    ];
    if (next === 'in_progress') {
      sets.push('started_at = ?', 'completed_at = ?');
      values.push(now, null);
    }
    if (isTerminalStatus(next)) {
      sets.push(
        `terminal_generation = terminal_generation + CASE WHEN status = ? THEN 0 ELSE 1 END`
      );
      values.push(next);
    }
    const won = this.db.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE space_tasks SET ${sets.join(', ')} WHERE space_id IS NOT NULL AND id = ? AND status IN (${placeholders})`
        )
        .run(...values, taskId, ...expectedStatuses);
      if (result.changes === 0) return false;
      this.upsertTaskSearchRow(taskId);
      this.deleteExpiredTerminalTaskMessageRows(taskId);
      return true;
    }, 'immediate')();
    if (!won) return 'superseded';
    this.reactiveDb?.notifyChange('space_tasks');
    return 'won';
  }

  casPostApprovalRouting(
    taskId: string,
    expect: {
      workflowRunId: string | null;
      approvedAt: number | null;
      priorPostApprovalSessionId: string | null;
    },
    routing: { postApprovalSessionId: string; postApprovalStartedAt: number },
    options: { requireSucceededRun?: boolean } = {}
  ): 'won' | 'superseded' {
    const now = Date.now();
    const stealDuplicatePointer = this.db.prepare(
      `UPDATE space_tasks
         SET post_approval_session_id = NULL,
             post_approval_started_at = NULL,
             post_approval_blocked_reason = CASE
               WHEN status = 'approved' THEN ?
               ELSE post_approval_blocked_reason
             END,
             updated_at = ?
       WHERE space_id IS NOT NULL AND post_approval_session_id = ? AND id != ?`
    );
    const recordRouting = this.db.prepare(
      `UPDATE space_tasks
         SET post_approval_session_id = ?,
             post_approval_started_at = ?,
             post_approval_blocked_reason = NULL,
             pending_checkpoint_type = NULL,
             pending_completion_submitted_by_node_id = NULL,
             pending_completion_submitted_at = NULL,
             pending_completion_reason = NULL,
             updated_at = ?
       WHERE space_id IS NOT NULL AND id = ?
         AND status = 'approved'
         AND ((? IS NULL AND workflow_run_id IS NULL) OR workflow_run_id = ?)
         AND ((? IS NULL AND approved_at IS NULL) OR approved_at = ?)
         AND ((? IS NULL AND post_approval_session_id IS NULL) OR post_approval_session_id = ?)
         AND NOT EXISTS (
           SELECT 1 FROM space_workflow_runs r
            WHERE r.id = space_tasks.workflow_run_id AND r.status = 'cancelled'
         )
         AND (
           ? = 0
           OR EXISTS (
             SELECT 1 FROM space_workflow_runs r
              WHERE r.id = space_tasks.workflow_run_id AND r.status = 'done'
           )
         )`
    );
    const tx = this.db.transaction(() => {
      const result = recordRouting.run(
        routing.postApprovalSessionId,
        routing.postApprovalStartedAt,
        now,
        taskId,
        expect.workflowRunId,
        expect.workflowRunId,
        expect.approvedAt,
        expect.approvedAt,
        expect.priorPostApprovalSessionId,
        expect.priorPostApprovalSessionId,
        options.requireSucceededRun ? 1 : 0
      );
      if (result.changes === 0) return false;
      stealDuplicatePointer.run(
        'post-approval routing pointer reclaimed by the canonical owner of the session; re-dispatch required',
        now,
        routing.postApprovalSessionId,
        taskId
      );
      this.upsertTaskSearchRow(taskId);
      return true;
    }, 'immediate');
    if (!tx()) return 'superseded';
    this.reactiveDb?.notifyChange('space_tasks');
    return 'won';
  }

  reserveSpawnForTick(
    taskId: string,
    allowedStatuses: readonly SpaceTaskStatus[]
  ): 'won' | 'superseded' {
    if (allowedStatuses.length === 0) return 'superseded';
    const placeholders = allowedStatuses.map(() => '?').join(', ');
    const result = this.db
      .prepare(
        `UPDATE space_tasks
         SET spawn_reservation_token = ?
         WHERE space_id IS NOT NULL AND id = ?
           AND status IN (${placeholders})
           AND spawn_reservation_token IS NULL`
      )
      .run(generateUUID(), taskId, ...allowedStatuses);
    return result.changes > 0 ? 'won' : 'superseded';
  }

  releaseSpawnReservation(taskId: string): void {
    this.db
      .prepare(
        `UPDATE space_tasks SET spawn_reservation_token = NULL WHERE space_id IS NOT NULL AND id = ?`
      )
      .run(taskId);
  }

  clearAllSpawnReservations(): void {
    this.db
      .prepare(`UPDATE space_tasks SET spawn_reservation_token = NULL WHERE space_id IS NOT NULL`)
      .run();
  }

  markReconcileCheckedAt(workflowRunId: string, checkedAt: number): void {
    this.db
      .prepare(
        `UPDATE space_tasks SET reconcile_checked_at = ?
          WHERE space_id IS NOT NULL AND workflow_run_id = ? AND status != 'archived'`
      )
      .run(checkedAt, workflowRunId);
  }

  archiveTask(id: string): SpaceTask | null {
    if (this.hasTaskWithoutSpace(id)) return null;
    const now = Date.now();
    const stmt = this.db.prepare(
      `UPDATE space_tasks SET status = 'archived', archived_at = ?, updated_at = ?,
        terminal_generation = terminal_generation + CASE WHEN status = 'archived' THEN 0 ELSE 1 END
       WHERE space_id IS NOT NULL AND id = ?`
    );
    this.db.transaction(() => {
      stmt.run(now, now, id);
      this.upsertTaskSearchRow(id);
      this.deleteTaskMessageRows(id);
      this.archiveTerminalTaskWorkerSessions(id);
    }, 'immediate')();
    this.reactiveDb?.notifyChange('space_tasks');
    return this.getTask(id);
  }

  deleteTask(id: string): boolean {
    if (this.hasTaskWithoutSpace(id)) return false;
    const stmt = this.db.prepare(`DELETE FROM space_tasks WHERE space_id IS NOT NULL AND id = ?`);
    const deleted = this.db.transaction(() => {
      if (stmt.run(id).changes === 0) return false;
      this.deleteTaskMessageSearchRows(id);
      return true;
    }, 'immediate')();
    if (deleted) this.reactiveDb?.notifyChange('space_tasks');
    return deleted;
  }

  deleteTasksForSpace(spaceId: string): void {
    this.db.transaction(() => {
      const rows = this.db
        .prepare(`SELECT id FROM space_tasks WHERE space_id = ?`)
        .all(spaceId) as Array<{
        id: string;
      }>;
      this.db.prepare(`DELETE FROM space_tasks WHERE space_id = ?`).run(spaceId);
      for (const row of rows) this.deleteTaskMessageSearchRows(row.id);
    }, 'immediate')();
    this.reactiveDb?.notifyChange('space_tasks');
  }

  countNonArchivedByWorkspacePath(spaceId: string, workspacePath: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM space_tasks
         WHERE space_id = ? AND workspace_path = ? AND status != 'archived'`
      )
      .get(spaceId, workspacePath) as { c: number } | undefined;
    return row?.c ?? 0;
  }

  promoteDraftTasksByCreator(createdByTaskId: string): number {
    const promoted = this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT id FROM space_tasks WHERE space_id IS NOT NULL AND created_by_task_id = ? AND status = 'draft'`
        )
        .all(createdByTaskId) as Array<{ id: string }>;
      const result = this.db
        .prepare(
          `UPDATE space_tasks SET status = 'open', updated_at = ? WHERE space_id IS NOT NULL AND created_by_task_id = ? AND status = 'draft'`
        )
        .run(Date.now(), createdByTaskId);
      for (const row of rows) this.upsertTaskSearchRow(row.id);
      return result.changes;
    }, 'immediate')();
    if (promoted > 0) this.reactiveDb?.notifyChange('space_tasks');
    return promoted;
  }

  listActive(): SpaceTask[] {
    const stmt = this.db.prepare(
      `SELECT * FROM space_tasks WHERE space_id IS NOT NULL AND status IN ('in_progress', 'review', 'blocked', 'approved')`
    );
    const rows = stmt.all() as Record<string, unknown>[];
    return rows.map((r) => this.rowToSpaceTask(r));
  }

  listActiveWithTaskAgentSession(): SpaceTask[] {
    const stmt = this.db.prepare(
      `SELECT * FROM space_tasks WHERE space_id IS NOT NULL AND status IN ('in_progress', 'review', 'blocked', 'approved') AND task_agent_session_id IS NOT NULL`
    );
    const rows = stmt.all() as Record<string, unknown>[];
    return rows.map((r) => this.rowToSpaceTask(r));
  }

  clearMissingTaskAgentSession(taskId: string, expectedSessionId: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE space_tasks SET task_agent_session_id = NULL
         WHERE id = ? AND task_agent_session_id = ?
           AND space_id IS NOT NULL AND archived_at IS NULL
           AND status IN ('in_progress', 'review', 'blocked', 'approved')
           AND NOT EXISTS (SELECT 1 FROM sessions WHERE id = ?)`
      )
      .run(taskId, expectedSessionId, expectedSessionId);
    if (result.changes > 0) this.reactiveDb?.notifyChange('space_tasks');
    return result.changes > 0;
  }

  getTaskBySessionId(sessionId: string): SpaceTask | null {
    const stmt = this.db.prepare(
      `SELECT * FROM space_tasks WHERE space_id IS NOT NULL AND task_agent_session_id = ? LIMIT 1`
    );
    const row = stmt.get(sessionId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.rowToSpaceTask(row);
  }

  getTaskByNumber(spaceId: string, taskNumber: number): SpaceTask | null {
    const row = this.db
      .prepare(`SELECT * FROM space_tasks WHERE space_id = ? AND task_number = ?`)
      .get(spaceId, taskNumber) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.rowToSpaceTask(row);
  }

  getDraftTasksByCreator(createdByTaskId: string): SpaceTask[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM space_tasks WHERE space_id IS NOT NULL AND created_by_task_id = ? AND status = 'open' ORDER BY created_at ASC`
      )
      .all(createdByTaskId) as Record<string, unknown>[];
    return rows.map((r) => this.rowToSpaceTask(r));
  }

  private rowToSpaceTask(row: Record<string, unknown>): SpaceTask {
    const rawWorkflowModelOverrides = row.workflow_model_overrides as string | null | undefined;
    let workflowModelOverrides: Record<string, string> | undefined;
    if (rawWorkflowModelOverrides) {
      try {
        const parsed = JSON.parse(rawWorkflowModelOverrides) as Record<string, unknown>;
        workflowModelOverrides = Object.fromEntries(
          Object.entries(parsed).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string'
          )
        );
      } catch {
        workflowModelOverrides = undefined;
      }
    }
    return {
      ...decodeTaskCoreRow(row),
      spaceId: row.space_id as string,
      taskNumber: (row.task_number as number | null) ?? 0,
      workflowRunId: (row.workflow_run_id as string | null) ?? undefined,
      preferredWorkflowId: (row.preferred_workflow_id as string | null) ?? undefined,
      createdByTaskId: (row.created_by_task_id as string | null) ?? undefined,
      createdBy: (row.created_by as string | null) ?? undefined,
      createdBySession: (row.created_by_session as string | null) ?? undefined,
      createdByTaskScheduleId: (row.created_by_task_schedule_id as string | null) ?? undefined,
      goalId: (row.goal_id as string | null) ?? undefined,
      evolutionScopeId: (row.evolution_scope_id as string | null) ?? undefined,
      workspacePath: (row.workspace_path as string | null) ?? null,
      workflowModelOverrides,
      activeSession: (row.active_session as 'worker' | 'leader' | null) ?? null,
      taskAgentSessionId: (row.task_agent_session_id as string | null) ?? undefined,
      blockReason: (row.block_reason as SpaceTask['blockReason']) ?? null,
      approvalSource: (row.approval_source as SpaceTask['approvalSource']) ?? null,
      approvalReason: (row.approval_reason as string | null) ?? null,
      approvedAt: (row.approved_at as number | null) ?? null,
      pendingCheckpointType:
        (row.pending_checkpoint_type as SpaceTask['pendingCheckpointType']) ?? null,
      pendingCompletionSubmittedByNodeId:
        (row.pending_completion_submitted_by_node_id as string | null) ?? null,
      pendingCompletionGeneration: (row.pending_completion_generation as number | null) ?? 0,
      pendingCompletionSubmittedAt: (row.pending_completion_submitted_at as number | null) ?? null,
      pendingCompletionReason: (row.pending_completion_reason as string | null) ?? null,
      reportedStatus: (row.reported_status as SpaceTask['reportedStatus']) ?? null,
      reportedSummary: (row.reported_summary as string | null) ?? null,
      postApprovalSessionId: (row.post_approval_session_id as string | null) ?? null,
      postApprovalStartedAt: (row.post_approval_started_at as number | null) ?? null,
      postApprovalBlockedReason: (row.post_approval_blocked_reason as string | null) ?? null,
      postApprovalSourceNodeId: (row.post_approval_source_node_id as string | null) ?? null,
      restrictions: parseRestrictions(row.restrictions),
      terminalGeneration: (row.terminal_generation as number) ?? 0,
    };
  }
}

function isTerminalStatus(status: SpaceTaskStatus): boolean {
  return (
    status === 'done' || status === 'blocked' || status === 'cancelled' || status === 'archived'
  );
}

function parseRestrictions(raw: unknown): TaskRestriction | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(raw) as TaskRestriction;
    if (
      parsed &&
      (parsed.type === 'rate_limit' || parsed.type === 'usage_limit') &&
      typeof parsed.resetAt === 'number'
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export const spaceTaskWrites = defineRepositoryOp(
  'space_tasks.write',
  'write',
  SpaceTaskRepository,
  [
    'createTask',
    'updateTask',
    'casPostApprovalRouting',
    'deleteTask',
    'promoteDraftTasksByCreator',
    'casStatus',
    'casStatusWithPayload',
    'clearMissingTaskAgentSession',
    'clearAllSpawnReservations',
    'markReconcileCheckedAt',
  ]
);

type SpaceTaskWriteMethod = (typeof spaceTaskWrites.methods)[number];

export type WriteSpaceTask = <K extends SpaceTaskWriteMethod>(
  method: K,
  ...args: SpaceTaskRepository[K] extends (...args: infer P) => unknown ? P : never
) => Promise<SpaceTaskRepository[K] extends (...args: never[]) => infer T ? Awaited<T> : never>;

export function spaceTaskWriter(
  db: BunDatabase,
  changes?: Pick<ReactiveDatabase, 'notifyChange'>
): WriteSpaceTask {
  return (method, ...args) => spaceTaskLaneFor(db, changes).call(spaceTaskWrites, method, ...args);
}
