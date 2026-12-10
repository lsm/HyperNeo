import { sdkMessageBodyAt } from './sdk-message-body-read.ts';
import { toSqlStringList } from '../sql-string-list.ts';
import type {
  Session,
  SessionContext,
  SessionType,
  SkillEnablementOverride,
} from '@hyperneo/shared';
import { initialSessionToolSelection } from './session-initial-tool-selection.ts';
import { claimExclusiveWorkspace } from './work-started-sessions-worker.ts';
import type { SessionUpdate } from './session-status-write.ts';
import type { Database as BunDatabase } from '../sqlite-compat.ts';
import type { SQLiteValue } from '../types.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import { neoSessionStatus } from '../../lib/neo/session-status.ts';
import { markGoalActivity } from './activity-marks-worker.ts';
import { JobQueueRepository } from './job-queue-repository.ts';
import type { ReactiveDatabase, TableChangeScope } from '../reactive-database.ts';
import {
  MESSAGE_SEARCH_TERMINAL_SESSION_TTL_MS,
  ROOM_SESSION_PREFIXES,
  ROOM_SESSION_TYPES,
  SEARCHABLE_MESSAGE_TYPES,
  TERMINAL_SPACE_TASK_STATUSES,
} from './message-search-admission.ts';
import {
  planSessionInputDraftWrite,
  type SessionInputDraftSnapshot,
  sessionInputDraftSnapshotFromRow,
} from './session-input-draft-write.ts';
import {
  refuseSessionStatusWrite,
  type SessionStatus,
  type SessionStatusFacts,
  type SessionWriteOutcome,
  TERMINAL_TASK_SESSION_ARCHIVE_STATUSES,
} from './session-status-write.ts';
import {
  buildSessionRuntimeSettingsWrite,
  planRuntimeSettingsPatch,
  type RuntimeSettingsPatch,
  type SessionRuntimeSettingsSnapshot,
  sessionRuntimeSettingsSnapshotFromRow,
} from './session-runtime-settings-write.ts';

import {
  commitToolPreferenceRows,
  type SessionMcpPreferenceEdit,
  type ToolPreferenceSnapshot,
} from './tool-preference-commit.ts';

export function sessionConfigReplacer(key: string, value: unknown): unknown {
  if (key === 'mcpServers') return undefined;
  if (key === 'workerOperations') return undefined;
  if (typeof value === 'function') return undefined;
  return value;
}

export interface SessionCreationOptions {
  enforceWorkspaceOwnership?: boolean;
  ownershipPath?: string;
  initialSkillOverrides?: SkillEnablementOverride[];
  exclusiveWorkspace?: { folder: string; identity: string };
}

export class ExclusiveWorkspaceCreationRejected extends Error {}

export class SessionRepository {
  constructor(
    private db: BunDatabase,
    private changes?: Pick<ReactiveDatabase, 'notifyChange'>
  ) {}

  private rowScope(id: string): TableChangeScope {
    const row = this.db
      .prepare('SELECT id, type, room_id, space_id, task_id FROM sessions WHERE id = ?')
      .get(id) as
      | {
          id: string;
          type: string | null;
          room_id: string | null;
          space_id: string | null;
          task_id: string | null;
        }
      | undefined;
    if (!row) return { sessionId: id };
    return {
      sessionId: row.id,
      sessionType: row.type ?? undefined,
      roomId: row.room_id ?? undefined,
      spaceId: row.space_id ?? undefined,
      taskId: row.task_id ?? undefined,
    };
  }

  private tableExists(tableName: string): boolean {
    try {
      const row = this.db.prepare(`SELECT name FROM sqlite_master WHERE name = ?`).get(tableName);
      return !!row;
    } catch {
      return false;
    }
  }

  private workspaceTablesExist(): boolean {
    return this.tableExists('space_workspaces') && this.tableExists('spaces');
  }

  private guardSpaceWorkspaceOwnership(spaceId: string, workspacePath: string): void {
    const owner = this.db
      .prepare(
        `SELECT space_id AS spaceId FROM (
          SELECT space_id FROM space_workspaces WHERE space_id = ? AND path = ?
          UNION ALL
          SELECT id AS space_id FROM spaces WHERE id = ? AND workspace_path = ?
        ) LIMIT 1`
      )
      .get(spaceId, workspacePath, spaceId, workspacePath) as { spaceId: string } | undefined;
    if (!owner) {
      throw new Error(
        `Workspace ${workspacePath} is not registered to space ${spaceId}; session creation blocked`
      );
    }
  }

  isWorkspaceRegisteredToSpace(spaceId: string, workspacePath: string): boolean {
    if (!this.workspaceTablesExist()) return true;
    const owner = this.db
      .prepare(
        `SELECT 1 FROM (
          SELECT space_id FROM space_workspaces WHERE space_id = ? AND path = ?
          UNION ALL
          SELECT id AS space_id FROM spaces WHERE id = ? AND workspace_path = ?
        ) LIMIT 1`
      )
      .get(spaceId, workspacePath, spaceId, workspacePath) as { '1': number } | undefined;
    return !!owner;
  }

  createSessionWithToolDefaults(session: Session, options?: SessionCreationOptions) {
    const selection = initialSessionToolSelection(this.db, session, options?.initialSkillOverrides);
    try {
      this.createSession(
        { ...session, config: { ...session.config, toolSelection: selection } },
        options
      );
      return { selection };
    } catch (error) {
      if (error instanceof ExclusiveWorkspaceCreationRejected) return { rejected: error.message };
      throw error;
    }
  }

  createSession(
    session: Session,
    options?: Pick<
      SessionCreationOptions,
      'enforceWorkspaceOwnership' | 'ownershipPath' | 'exclusiveWorkspace'
    >
  ): void {
    const stmt = this.db.prepare(
      `INSERT INTO sessions (id, title, workspace_path, created_at, last_active_at, status, config, metadata, is_worktree, worktree_path, main_repo_path, worktree_branch, git_branch, sdk_session_id, acp_session_id, sdk_origin_path, available_commands, processing_state, archived_at, type, session_context, parent_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const values = [
      session.id,
      session.title,
      session.workspacePath,
      session.createdAt,
      session.lastActiveAt,
      session.status,
      JSON.stringify(session.config, sessionConfigReplacer),
      JSON.stringify(session.metadata),
      session.worktree?.isWorktree ? 1 : 0,
      session.worktree?.worktreePath ?? null,
      session.worktree?.mainRepoPath ?? null,
      session.worktree?.branch ?? null,
      session.gitBranch ?? null,
      session.sdkSessionId ?? null,
      session.acpSessionId ?? null,
      session.sdkOriginPath ?? null,
      session.availableCommands ? JSON.stringify(session.availableCommands) : null,
      session.processingState ?? null,
      session.archivedAt ?? null,
      session.type ?? 'worker',
      session.context ? JSON.stringify(session.context) : null,
      session.parentSessionId ?? null,
    ];

    const spaceId = session.context?.spaceId;
    const ownershipPath = options?.ownershipPath;
    const claim = options?.exclusiveWorkspace;
    const guardWorkspace =
      options?.enforceWorkspaceOwnership && spaceId && ownershipPath && this.workspaceTablesExist();
    const insert = () => {
      if (guardWorkspace) this.guardSpaceWorkspaceOwnership(spaceId, ownershipPath);
      if (claim) claimExclusiveWorkspace(this.db, session.id, claim.folder, claim.identity);
      stmt.run(...values);
    };
    try {
      if (guardWorkspace || claim) this.db.transaction(insert)();
      else insert();
    } catch (error) {
      if (claim)
        throw new ExclusiveWorkspaceCreationRejected(
          error instanceof Error ? error.message : String(error)
        );
      throw error;
    }
    this.changes?.notifyChange('sessions', {
      sessionId: session.id,
      sessionType: session.type,
      roomId: session.context?.roomId,
      spaceId: session.context?.spaceId,
      taskId: session.context?.taskId,
    });
  }

  listProcessingSessionIds(): string[] {
    return (
      this.db
        .prepare(
          `SELECT id FROM sessions
            WHERE status = 'active'
              AND json_valid(processing_state)
              AND json_extract(processing_state, '$.status') = 'processing'
              AND NOT (json_valid(session_context)
                AND json_extract(session_context, '$.spaceId') IS NOT NULL)`
        )
        .all() as Array<{ id: string }>
    ).map((row) => row.id);
  }

  getSession(id: string): Session | null {
    const stmt = this.db.prepare(`SELECT * FROM sessions WHERE id = ?`);
    const row = stmt.get(id) as Record<string, unknown> | undefined;

    if (!row) return null;

    return this.rowToSession(row);
  }

  getSessionIncarnation(id: string): number | null {
    const row = this.db
      .prepare(
        `SELECT i.incarnation FROM sessions s
         LEFT JOIN session_incarnations i ON s.id = i.session_id WHERE s.id = ?`
      )
      .get(id) as { incarnation: number } | undefined;
    if (!row) return null;
    if (!Number.isSafeInteger(row.incarnation) || row.incarnation < 1)
      throw new Error('Invalid session incarnation');
    return row.incarnation;
  }

  listSessions(options: {
    workspacePaths: true;
  }): { workspace: string | null; main: string | null; execution: string | null }[];
  listSessions(options?: {
    status?: string;
    includeArchived?: boolean;
    includeSpaceSessions?: boolean;
  }): Session[];
  listSessions(options?: {
    status?: string;
    includeArchived?: boolean;
    includeSpaceSessions?: boolean;
    workspacePaths?: boolean;
  }): Session[] | { workspace: string | null; main: string | null; execution: string | null }[] {
    let sql = options?.workspacePaths
      ? `SELECT workspace_path AS workspace, main_repo_path AS main,
        CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.executionProjectPath') END AS execution
        FROM sessions
        WHERE status != 'archived'
          AND (status != 'ended' OR (COALESCE(type, 'worker') = 'worker'
            AND room_id IS NULL AND space_id IS NULL))`
      : `SELECT * FROM sessions
				WHERE type NOT IN ('lobby', 'spaces_global', 'room_chat', 'planner', 'coder', 'leader', 'space_chat')
				AND room_id IS NULL`;
    const params: string[] = [];
    if (!options?.workspacePaths && !options?.includeSpaceSessions) {
      sql += ` AND space_id IS NULL`;
    }

    if (!options?.workspacePaths) {
      if (options?.status) {
        sql += ` AND status = ?`;
        params.push(options.status);
      } else if (!options?.includeArchived) {
        sql += ` AND status != 'archived'`;
      }
    }

    sql += ` ORDER BY last_active_at DESC`;

    const stmt = this.db.prepare(sql);
    const rows = stmt.all(...params) as Record<string, unknown>[];

    if (options?.workspacePaths)
      return rows as { workspace: string | null; main: string | null; execution: string | null }[];
    return rows.map((r) => this.rowToSession(r));
  }

  countHumanSessions(): number {
    const row = this.db.prepare(`SELECT total_count FROM session_counters WHERE id = 1`).get() as
      | { total_count: number }
      | undefined;
    return row?.total_count ?? 0;
  }

  markRestartInterruptedTurns(): number {
    return this.db
      .prepare(
        `UPDATE sessions
         SET processing_state = CASE json_extract(processing_state, '$.status')
           WHEN 'processing' THEN json_object(
             'status', 'interrupted',
             'reason', 'restart',
             'messageId', json_extract(processing_state, '$.messageId')
           )
           ELSE json_object(
             'status', 'interrupted',
             'reason', 'restart',
             'messageId', json_extract(processing_state, '$.messageId'),
             'resumeAt', json_extract(processing_state, '$.retryAt')
           )
         END
         WHERE json_valid(processing_state)
           AND (json_extract(processing_state, '$.status') = 'processing'
             OR (json_extract(processing_state, '$.status') = 'rate_limit_cooldown'
               AND json_type(processing_state, '$.retryAt') IN ('integer', 'real')
               AND COALESCE(json_extract(processing_state, '$.manualRetry'), 0) = 0
               AND NOT (json_valid(session_context)
                 AND json_extract(session_context, '$.spaceId') IS NOT NULL)))`
      )
      .run().changes;
  }

  listRestartCooldownResumes(): Array<{ sessionId: string; resumeAt: number }> {
    return (
      this.db
        .prepare(
          `SELECT id, json_extract(processing_state, '$.resumeAt') AS resume_at FROM sessions
            WHERE status = 'active'
              AND json_valid(processing_state)
              AND json_extract(processing_state, '$.status') = 'interrupted'
              AND json_extract(processing_state, '$.reason') = 'restart'
              AND json_type(processing_state, '$.resumeAt') IN ('integer', 'real')`
        )
        .all() as Array<{ id: string; resume_at: number }>
    ).map((row) => ({ sessionId: row.id, resumeAt: row.resume_at }));
  }

  takeRestartCooldownResume(sessionId: string): boolean {
    return (
      this.db
        .prepare(
          `UPDATE sessions
           SET processing_state = json_remove(processing_state, '$.resumeAt')
           WHERE id = ?
             AND json_valid(processing_state)
             AND json_extract(processing_state, '$.status') = 'interrupted'
             AND json_extract(processing_state, '$.reason') = 'restart'
             AND json_type(processing_state, '$.resumeAt') IN ('integer', 'real')`
        )
        .run(sessionId).changes > 0
    );
  }

  clearRestartResume(sessionId: string): boolean {
    return (
      this.db
        .prepare(
          `UPDATE sessions SET processing_state = json_object('status', 'interrupted')
           WHERE id = ?
             AND json_valid(processing_state)
             AND json_extract(processing_state, '$.status') = 'interrupted'
             AND json_extract(processing_state, '$.reason') = 'restart'
             AND json_type(processing_state, '$.resumeAt') IN ('integer', 'real')`
        )
        .run(sessionId).changes > 0
    );
  }

  listAcpSessionIds(): Array<{ sessionId: string; acpSessionId: string }> {
    const rows = this.db
      .prepare(
        `SELECT id, acp_session_id FROM sessions
         WHERE acp_session_id IS NOT NULL
           AND json_valid(config)
           AND json_extract(config, '$.provider') = 'acp'`
      )
      .all() as Array<{ id: string; acp_session_id: string }>;
    return rows.map((row) => ({ sessionId: row.id, acpSessionId: row.acp_session_id }));
  }

  guardedUpdateSession(
    id: string,
    updates: SessionUpdate,
    readStatus: SessionStatus | null
  ): SessionWriteOutcome {
    const refusal = updates.status
      ? refuseSessionStatusWrite(updates.status, readStatus, this.sessionStatusFacts(id))
      : null;
    if (refusal) return refusal;
    this.updateSession(id, updates);
    const processing = neoSessionStatus(updates.processingState);
    if (processing === 'idle' || processing === 'interrupted') {
      new JobQueueRepository(this.db).wakeWorkerInputs(id, Date.now());
    }
    return 'written';
  }

  private sessionStatusFacts(id: string): SessionStatusFacts | null {
    const terminalTask = this.tableExists('space_tasks')
      ? `EXISTS (
           SELECT 1 FROM space_tasks t
           WHERE t.status IN (${toSqlStringList(TERMINAL_TASK_SESSION_ARCHIVE_STATUSES)})
             AND (t.id = s.task_id OR t.task_agent_session_id = s.id
               OR s.id LIKE ('space:%:task:' || t.id || ':%'))
         ) AND COALESCE(s.type, 'worker') NOT IN ('room_chat', 'space_chat', 'spaces_global')`
      : '0';
    const row = this.db
      .prepare(`SELECT s.status, ${terminalTask} AS terminal_task FROM sessions s WHERE s.id = ?`)
      .get(id) as { status: SessionStatus; terminal_task: number } | undefined;
    return row ? { status: row.status, terminalTask: row.terminal_task === 1 } : null;
  }

  updateSession(id: string, updates: SessionUpdate, now: number = Date.now()): void {
    const fields: string[] = [];
    const values: SQLiteValue[] = [];

    if (updates.title) {
      fields.push('title = ?');
      values.push(updates.title);
    }
    if ('workspacePath' in updates) {
      fields.push('workspace_path = ?');
      values.push(updates.workspacePath ?? null);
    }
    if (updates.status) {
      fields.push('status = ?');
      values.push(updates.status);
    }
    if (updates.lastActiveAt) {
      fields.push('last_active_at = ?');
      values.push(updates.lastActiveAt);
    }
    if (updates.metadata) {
      const existing = this.getSession(id);
      const mergedMetadata = existing ? { ...existing.metadata } : {};
      for (const [key, value] of Object.entries(updates.metadata)) {
        if (value === undefined || value === null) {
          delete mergedMetadata[key as keyof typeof mergedMetadata];
        } else {
          (mergedMetadata as Record<string, unknown>)[key] = value;
        }
      }
      fields.push('metadata = ?');
      values.push(JSON.stringify(mergedMetadata));
    }
    if (updates.config) {
      const existing = this.getSession(id);
      const mergedConfig = existing ? { ...existing.config, ...updates.config } : updates.config;
      let serializedConfig: string;
      try {
        serializedConfig = JSON.stringify(mergedConfig, sessionConfigReplacer);
      } catch (err) {
        throw new Error(
          `updateSession: failed to serialize config for session "${id}": ${err instanceof Error ? err.message : String(err)}`
        );
      }
      fields.push(`config = CASE WHEN json_valid(config) AND json_type(config, '$.toolSelection') IS NOT NULL
        THEN CASE WHEN json_type(config, '$.tools') IS NOT NULL
          THEN json_set(?, '$.toolSelection', json_extract(config, '$.toolSelection'), '$.tools', json_extract(config, '$.tools'))
          ELSE json_remove(json_set(?, '$.toolSelection', json_extract(config, '$.toolSelection')), '$.tools') END
        ELSE ? END`);
      values.push(serializedConfig, serializedConfig, serializedConfig);
    }
    if ('sdkSessionId' in updates) {
      fields.push('sdk_session_id = ?');
      values.push(updates.sdkSessionId ?? null);
    }
    if ('acpSessionId' in updates) {
      fields.push('acp_session_id = ?');
      values.push(updates.acpSessionId ?? null);
    }
    if ('sdkOriginPath' in updates) {
      fields.push('sdk_origin_path = ?');
      values.push(updates.sdkOriginPath ?? null);
    }
    if (updates.availableCommands !== undefined) {
      fields.push('available_commands = ?');
      values.push(updates.availableCommands ? JSON.stringify(updates.availableCommands) : null);
    }
    if (updates.processingState !== undefined) {
      fields.push('processing_state = ?');
      values.push(updates.processingState ?? null);
    }
    if (updates.archivedAt !== undefined) {
      fields.push('archived_at = ?');
      values.push(updates.archivedAt ?? null);
    }
    if ('worktree' in updates) {
      if (updates.worktree === undefined || updates.worktree === null) {
        fields.push(
          'is_worktree = ?',
          'worktree_path = ?',
          'main_repo_path = ?',
          'worktree_branch = ?'
        );
        values.push(0, null, null, null);
      } else {
        fields.push(
          'is_worktree = ?',
          'worktree_path = ?',
          'main_repo_path = ?',
          'worktree_branch = ?'
        );
        values.push(
          1,
          updates.worktree.worktreePath,
          updates.worktree.mainRepoPath,
          updates.worktree.branch
        );
      }
    }

    if (updates.type !== undefined) {
      fields.push('type = ?');
      values.push(updates.type);
    }

    if ('context' in updates) {
      fields.push('session_context = ?');
      values.push(updates.context ? JSON.stringify(updates.context) : null);
    }

    if (fields.length > 0) {
      values.push(id);
      const stmt = this.db.prepare(`UPDATE sessions SET ${fields.join(', ')} WHERE id = ?`);
      stmt.run(...values);
      const shouldRebuildSearchRows =
        updates.status !== undefined || updates.type !== undefined || 'context' in updates;
      if (updates.status === 'archived') {
        const marked = this.detachChildren(id, now);
        this.deleteMessageSearchRows(id);
        if (marked) this.changes?.notifyChange('activity_marks');
      } else if (shouldRebuildSearchRows) {
        this.rebuildMessageSearchRows(id, now);
      }
      if (updates.title !== undefined) {
        this.updateMessageSearchSessionTitle(id, updates.title);
      }
    }
    this.changes?.notifyChange(
      'sessions',
      updates.type !== undefined || 'context' in updates ? undefined : this.rowScope(id)
    );
  }

  captureSessionInputDraft(id: string): SessionInputDraftSnapshot | null {
    const row = this.db
      .prepare(
        `SELECT s.id, s.metadata, i.incarnation FROM sessions s
         LEFT JOIN session_incarnations i ON i.session_id = s.id
         WHERE s.id = ? AND s.status NOT IN ('archived', 'ended') AND s.archived_at IS NULL`
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? sessionInputDraftSnapshotFromRow(row) : null;
  }

  casSessionInputDraft(
    snapshot: SessionInputDraftSnapshot,
    text: string | null
  ): 'won' | 'superseded' | 'invalid' {
    const write = planSessionInputDraftWrite(snapshot, text);
    if ('kind' in write) return 'invalid';
    const result = this.db.prepare(write.sql).run(...write.values);
    return result.changes > 0 ? 'won' : 'superseded';
  }

  captureSessionRuntimeSettings(id: string): SessionRuntimeSettingsSnapshot | null {
    const row = this.db
      .prepare(
        `SELECT s.id AS id, i.incarnation AS incarnation, s.config AS config, s.metadata AS metadata,
                s.session_context AS session_context, s.status AS status, s.type AS type,
                s.archived_at AS archived_at, s.processing_state AS processing_state,
                s.parent_id AS parent_id, s.workspace_path AS workspace_path,
                s.is_worktree AS is_worktree, s.worktree_path AS worktree_path,
                s.main_repo_path AS main_repo_path, s.worktree_branch AS worktree_branch,
                s.sdk_session_id AS sdk_session_id, s.acp_session_id AS acp_session_id,
                s.sdk_origin_path AS sdk_origin_path
         FROM sessions s
         LEFT JOIN session_incarnations i ON i.session_id = s.id
         WHERE s.id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return sessionRuntimeSettingsSnapshotFromRow(row);
  }

  casSessionRuntimeSettings(
    snapshot: SessionRuntimeSettingsSnapshot,
    patch: RuntimeSettingsPatch
  ): 'won' | 'superseded' {
    const incarnation = this.getSessionIncarnation(snapshot.id);
    if (incarnation === null || incarnation !== snapshot.incarnation) return 'superseded';
    const write = buildSessionRuntimeSettingsWrite(snapshot, planRuntimeSettingsPatch(patch));
    const result = this.db.prepare(write.sql).run(...write.values);
    return result.changes > 0 ? 'won' : 'superseded';
  }

  casSessionToolPreferences(
    snapshot: SessionRuntimeSettingsSnapshot,
    patch: RuntimeSettingsPatch,
    guards: readonly ToolPreferenceSnapshot[],
    override?: SessionMcpPreferenceEdit
  ): 'won' | 'superseded' {
    if (
      override &&
      (override.before.key.scope_type !== 'session' || override.before.key.scope_id !== snapshot.id)
    )
      throw new Error('Tool override must belong to the captured session');
    const outcome = commitToolPreferenceRows(
      this.db,
      [...guards, ...(override ? [override.before] : [])],
      () => {
        if (this.casSessionRuntimeSettings(snapshot, patch) !== 'won') return false;
        if (override) {
          const key = override.before.key;
          if (override.enabled === null)
            this.db
              .prepare(
                'DELETE FROM mcp_enablement WHERE server_id=? AND scope_type=? AND scope_id=?'
              )
              .run(key.server_id, key.scope_type, key.scope_id);
          else
            this.db
              .prepare(
                'INSERT INTO mcp_enablement (server_id,scope_type,scope_id,enabled) VALUES (?,?,?,?) ON CONFLICT(server_id,scope_type,scope_id) DO UPDATE SET enabled=excluded.enabled'
              )
              .run(key.server_id, key.scope_type, key.scope_id, override.enabled ? 1 : 0);
        }
        return true;
      }
    );
    if (outcome === 'won') {
      this.changes?.notifyChange('sessions', this.rowScope(snapshot.id));
      if (override) this.changes?.notifyChange('mcp_enablement');
    }
    return outcome;
  }

  private updateMessageSearchSessionTitle(sessionId: string, title: string): void {
    if (!this.tableExists('message_search_content')) return;
    this.db
      .prepare(
        `UPDATE message_search_content SET title = ? WHERE kind = 'message' AND session_id = ?`
      )
      .run(title, sessionId);
  }

  private deleteMessageSearchRows(sessionId: string): void {
    if (!this.tableExists('message_search_content')) return;
    this.db
      .prepare(`DELETE FROM message_search_content WHERE kind = 'message' AND session_id = ?`)
      .run(sessionId);
  }

  private rebuildMessageSearchRows(sessionId: string, now: number): void {
    if (!this.tableExists('message_search_content') || !this.tableExists('sdk_messages')) return;
    const hasSpaceTasks = this.tableExists('space_tasks');
    const retentionCutoffMs = now - MESSAGE_SEARCH_TERMINAL_SESSION_TTL_MS;
    const spaceTaskColumns = hasSpaceTasks
      ? 'st.space_id, st.task_number'
      : 'NULL AS space_id, NULL AS task_number';
    const spaceTaskJoin = hasSpaceTasks ? 'LEFT JOIN space_tasks st ON st.id = sm.task_id' : '';
    const roomPrefixGuards = ROOM_SESSION_PREFIXES.map(
      (prefix) => `sm.session_id NOT LIKE '${prefix.replace(/'/g, "''")}%'`
    ).join(' AND ');
    const spaceTaskPolicy = hasSpaceTasks
      ? `AND COALESCE(st.status, '') != 'archived'
				  AND NOT (
					COALESCE(st.status, '') IN (${toSqlStringList(TERMINAL_SPACE_TASK_STATUSES)})
					AND COALESCE(COALESCE(st.completed_at, st.updated_at) < ?, 0)
				  )`
      : '';
    this.deleteMessageSearchRows(sessionId);
    const params: SQLiteValue[] = [sessionId, retentionCutoffMs];
    if (hasSpaceTasks) params.push(retentionCutoffMs);
    this.db
      .prepare(
        `INSERT INTO message_search_content (
					kind, source_id, message_id, session_id, task_id, space_id, task_number,
					message_type, title, body, timestamp
				)
				SELECT 'message', id, message_id, session_id, task_id, space_id, task_number,
					message_type, title, body, timestamp
				FROM (
					SELECT
						sm.id,
						COALESCE(CASE WHEN json_valid(${sdkMessageBodyAt('sm.rowid')}) THEN json_extract(${sdkMessageBodyAt('sm.rowid')}, '$.uuid') END, sm.id) AS message_id,
						sm.session_id,
						sm.task_id,
						${spaceTaskColumns},
						sm.message_type,
						s.title,
						CASE
							WHEN json_type(${sdkMessageBodyAt('sm.rowid')}, '$.message.content') = 'array' THEN (
								SELECT GROUP_CONCAT(
									COALESCE(json_extract(value, '$.text'), json_extract(value, '$.thinking')),
									char(10)
								)
								FROM json_each(${sdkMessageBodyAt('sm.rowid')}, '$.message.content')
								WHERE json_extract(value, '$.type') IN ('text', 'thinking')
							)
							WHEN json_type(${sdkMessageBodyAt('sm.rowid')}, '$.message.content') = 'text' THEN
								json_extract(${sdkMessageBodyAt('sm.rowid')}, '$.message.content')
							ELSE NULL
						END AS body,
						CAST(strftime('%s', sm.timestamp) AS INTEGER) * 1000
							+ CAST(substr(strftime('%f', sm.timestamp), 4, 3) AS INTEGER) AS timestamp
					FROM sdk_messages sm
					JOIN sessions s ON s.id = sm.session_id
					${spaceTaskJoin}
					WHERE sm.session_id = ?
					  AND json_valid(${sdkMessageBodyAt('sm.rowid')})
					  AND sm.message_type IN (${toSqlStringList(SEARCHABLE_MESSAGE_TYPES)})
					  AND NOT EXISTS (
							SELECT 1
							FROM sdk_message_replacements replacement
							WHERE replacement.session_id = sm.session_id
							  AND replacement.target_uuid = COALESCE(sm.sdk_uuid, sm.id)
							  AND replacement.source_message_id != sm.id
						  )
						  AND (sm.message_type != 'user' OR COALESCE(sm.send_status, 'consumed') IN ('consumed', 'failed'))
					  AND COALESCE(s.status, '') != 'archived'
					  AND NOT (
							COALESCE(s.status, '') = 'ended'
							AND COALESCE(
								CAST(strftime('%s', s.last_active_at) AS INTEGER) * 1000
									+ CAST(substr(strftime('%f', s.last_active_at), 4, 3) AS INTEGER) < ?,
								0
							)
						  )
					  AND COALESCE(s.type, 'worker') NOT IN (${toSqlStringList(ROOM_SESSION_TYPES)})
					  AND COALESCE(s.room_id, '') = ''
					  AND ${roomPrefixGuards}
					  AND (
						(sm.session_id NOT LIKE '%:%' AND COALESCE(s.type, 'worker') = 'worker')
						OR sm.session_id LIKE 'space:%'
						OR s.type IN ('space_chat')
					  )
					  ${spaceTaskPolicy}
				) projected
				WHERE TRIM(
					COALESCE(projected.body, ''),
					' ' || char(9) || char(10) || char(11) || char(12) || char(13)
				) != ''`
      )
      .run(...params);
  }

  deleteSession(id: string): void {
    const deleteOverrides = this.db.prepare(
      `DELETE FROM mcp_enablement WHERE scope_type = 'session' AND scope_id = ?`
    );
    const deleteSearchRows = this.tableExists('message_search_content')
      ? this.db.prepare(
          `DELETE FROM message_search_content WHERE kind = 'message' AND session_id = ?`
        )
      : null;
    const deleteTurnEndRows = this.tableExists('delivery_turn_end')
      ? this.db.prepare(`DELETE FROM delivery_turn_end WHERE session_id = ?`)
      : null;
    const deleteGoals = this.tableExists('neo_goals')
      ? this.db.prepare(`DELETE FROM neo_goals WHERE owner_session_id = ? RETURNING id`)
      : null;
    const deleteSession = this.db.prepare(`DELETE FROM sessions WHERE id = ?`);
    const marked = this.db.transaction(() => {
      const now = Date.now();
      const detached = this.detachChildren(id, now);
      deleteOverrides.run(id);
      deleteSearchRows?.run(id);
      deleteTurnEndRows?.run(id);
      const deleted = (deleteGoals?.all(id) ?? []) as { id: string }[];
      for (const goal of deleted) markGoalActivity(this.db, goal.id, now);
      deleteSession.run(id);
      return detached || deleted.length > 0;
    })();
    if (marked) this.changes?.notifyChange('activity_marks');
    this.changes?.notifyChange('sessions', { sessionId: id });
  }

  listChildren(parentId: string): Session[] {
    const rows = this.db
      .prepare(`SELECT * FROM sessions WHERE parent_id = ? AND status != 'archived'`)
      .all(parentId) as Record<string, unknown>[];
    return rows.map((row) => this.rowToSession(row));
  }

  private markSessionGoals(sessions: { id: string }[], now: number): boolean {
    if (!sessions.length || !this.tableExists('neo_goals')) return false;
    const query = this.db.prepare('SELECT id FROM neo_goals WHERE owner_session_id = ?');
    let marked = false;
    for (const session of sessions) {
      const goals = query.all(session.id) as { id: string }[];
      for (const goal of goals) markGoalActivity(this.db, goal.id, now);
      marked ||= goals.length > 0;
    }
    return marked;
  }

  private detachChildren(id: string, now: number): boolean {
    const detached = this.db
      .prepare('UPDATE sessions SET parent_id = NULL WHERE parent_id = ? RETURNING id')
      .all(id) as { id: string }[];
    return this.markSessionGoals(detached, now);
  }

  detachFromParent(id: string): void {
    this.setParent(id, null);
  }

  setParent(id: string, parentId: string | null): void {
    const reparented = this.db
      .prepare(
        'UPDATE sessions SET parent_id = ?1 WHERE id = ?2 AND parent_id IS NOT ?1 RETURNING id'
      )
      .all(parentId, id) as { id: string }[];
    if (this.markSessionGoals(reparented, Date.now())) this.changes?.notifyChange('activity_marks');
    this.changes?.notifyChange('sessions', { sessionId: id });
  }

  setLastError(id: string, lastError: string | null): void {
    this.db.prepare(`UPDATE sessions SET last_error = ? WHERE id = ?`).run(lastError, id);
    this.changes?.notifyChange('sessions');
  }

  archiveSession(id: string): void {
    this.updateSession(id, { status: 'archived' });
  }

  rowToSession(row: Record<string, unknown>): Session {
    const isWorktree = row.is_worktree === 1;
    const worktree = isWorktree
      ? {
          isWorktree: true as const,
          worktreePath: row.worktree_path as string,
          mainRepoPath: row.main_repo_path as string,
          branch: row.worktree_branch as string,
        }
      : undefined;

    const availableCommands =
      row.available_commands && typeof row.available_commands === 'string'
        ? (JSON.parse(row.available_commands) as string[])
        : undefined;

    const sessionContext =
      row.session_context && typeof row.session_context === 'string'
        ? (JSON.parse(row.session_context) as SessionContext)
        : undefined;

    return {
      id: row.id as string,
      title: row.title as string,
      workspacePath: (row.workspace_path as string | null) ?? null,
      createdAt: row.created_at as string,
      lastActiveAt: row.last_active_at as string,
      status: row.status as 'active' | 'paused' | 'ended' | 'archived',
      config: JSON.parse(row.config as string),
      metadata: JSON.parse(row.metadata as string),
      worktree,
      gitBranch: (row.git_branch as string | null) ?? undefined,
      sdkSessionId: (row.sdk_session_id as string | null) ?? undefined,
      acpSessionId: (row.acp_session_id as string | null) ?? undefined,
      sdkOriginPath: (row.sdk_origin_path as string | null) ?? undefined,
      availableCommands,
      processingState: (row.processing_state as string | null) ?? undefined,
      archivedAt: (row.archived_at as string | null) ?? undefined,
      type: (row.type as SessionType) ?? 'worker',
      context: sessionContext,
      parentSessionId: (row.parent_id as string | null) ?? null,
    };
  }

  findLobbySession(): Session | null {
    const stmt = this.db.prepare(`SELECT * FROM sessions WHERE type = 'lobby' LIMIT 1`);
    const row = stmt.get() as Record<string, unknown> | undefined;

    if (!row) return null;

    return this.rowToSession(row);
  }

  listSessionsByType(type: SessionType): Session[] {
    const stmt = this.db.prepare(
      `SELECT * FROM sessions WHERE type = ? ORDER BY last_active_at DESC`
    );
    const rows = stmt.all(type) as Record<string, unknown>[];

    return rows.map((r) => this.rowToSession(r));
  }

  listSessionsBySpaceAgent(spaceId: string, agentId: string): Session[] {
    const stmt = this.db.prepare(
      `SELECT * FROM sessions
			 WHERE space_id = ?
			   AND json_extract(metadata, '$.promptProvenance.agentId') = ?
			 ORDER BY last_active_at DESC`
    );
    const rows = stmt.all(spaceId, agentId) as Record<string, unknown>[];

    return rows.map((r) => this.rowToSession(r));
  }

  getSessionsByIds(ids: string[]): Map<string, Session> {
    const result = new Map<string, Session>();
    if (ids.length === 0) return result;

    const CHUNK_SIZE = 900;
    for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
      const chunk = ids.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const stmt = this.db.prepare(`SELECT * FROM sessions WHERE id IN (${placeholders})`);
      const rows = stmt.all(...chunk) as Record<string, unknown>[];
      for (const row of rows) {
        const session = this.rowToSession(row);
        result.set(session.id, session);
      }
    }

    return result;
  }

  countActiveSessionsByWorkspacePath(spaceId: string, workspacePath: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM sessions
          WHERE space_id = ?
            AND (workspace_path = ? OR main_repo_path = ?)
            AND status NOT IN ('archived', 'ended')`
      )
      .get(spaceId, workspacePath, workspacePath) as { c: number } | undefined;
    return row?.c ?? 0;
  }
}

export const sessionWrites = defineRepositoryOp('sessions.write', 'write', SessionRepository, [
  'createSession',
  'createSessionWithToolDefaults',
  'guardedUpdateSession',
  'deleteSession',
  'detachFromParent',
  'setParent',
  'setLastError',
  'markRestartInterruptedTurns',
  'takeRestartCooldownResume',
  'clearRestartResume',
  'casSessionInputDraft',
  'casSessionRuntimeSettings',
  'casSessionToolPreferences',
]);
