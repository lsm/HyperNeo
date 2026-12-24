import type { NamedQuery } from '../../../daemon/src/lib/live-query/types.ts';
import { ensureTaskMessageRows } from '../../../daemon/src/storage/schema/task-message-rows.ts';
import type { Database } from '../../../daemon/src/storage/sqlite-compat.ts';
import { mapActiveTurnEntryRow } from './activity-preview.ts';
import {
  MAX_SPACE_TASK_MESSAGES_COMPACT_WINDOW,
  SPACE_TASK_MESSAGES_BY_TASK_COMPACT_SQL,
} from './compact-task-messages.ts';
import { MCP_ENABLEMENT_BY_SPACE_SQL, mapMcpEnablementBySpaceRow } from './mcp-enablement.ts';
import {
  buildSpaceSessionsScopeFilter,
  DEBOUNCE_SPACE_SESSIONS_MS,
  mapSpaceSessionRow,
  SPACE_SESSIONS_BY_SPACE_SQL,
} from './sessions.ts';
import { SPACE_TASK_ACTIVE_TURN_ENTRIES_BY_TASK_SQL } from './task-active-turn.ts';
import {
  mapSpaceTaskActivityRow,
  NODE_EXECUTIONS_BY_RUN_SQL,
  SPACE_TASK_ACTIVITY_BY_TASK_SQL,
} from './task-activity.ts';
import { buildTaskScopeFilter } from './task-delivery.ts';
import {
  DEBOUNCE_SPACE_TASK_FEEDS_MS,
  mapSpaceTaskMessageRow,
  SPACE_TASK_MESSAGES_BY_TASK_SQL,
} from './task-messages.ts';
import {
  buildSpaceWorkspacesScopeFilter,
  mapSpaceWorkspaceRow,
  SPACE_WORKSPACES_BY_SPACE_SQL,
} from './workspaces.ts';

function admitSpaceTask([taskId]: ReadonlyArray<unknown>, db: Database): void {
  let spaceTask: { space_id: string } | null = null;
  try {
    spaceTask = db
      .prepare('SELECT space_id FROM space_tasks WHERE id = ? AND space_id IS NOT NULL')
      .get(taskId as string) as {
      space_id: string;
    } | null;
  } catch {
    spaceTask = null;
  }
  if (!spaceTask) {
    throw new Error(`Unauthorized: space task "${taskId}" not found`);
  }
}

function admitActiveTurn(params: ReadonlyArray<unknown>, db: Database): void {
  admitSpaceTask(params, db);
  ensureTaskMessageRows(db, params[0] as string);
}

function admitCompactTaskMessages(params: ReadonlyArray<unknown>, db: Database): void {
  admitSpaceTask(params, db);
  const limit = params[1];
  if (
    typeof limit !== 'number' ||
    !Number.isInteger(limit) ||
    limit <= 0 ||
    limit > MAX_SPACE_TASK_MESSAGES_COMPACT_WINDOW
  ) {
    throw new Error(
      `Unauthorized: spaceTaskMessages.byTask.compact limit must be an integer in [1, ${MAX_SPACE_TASK_MESSAGES_COMPACT_WINDOW}], got ${String(limit)}`
    );
  }
  ensureTaskMessageRows(db, params[0] as string);
}

function admitSpace([spaceId]: ReadonlyArray<unknown>, db: Database): void {
  if (!db.prepare('SELECT id FROM spaces WHERE id = ?').get(spaceId as string)) {
    throw new Error(`Unauthorized: space "${spaceId}" not found`);
  }
}

export const SPACE_LIVE_QUERIES: ReadonlyMap<string, NamedQuery> = new Map<string, NamedQuery>([
  [
    'spaceTaskActivity.byTask',
    {
      sql: SPACE_TASK_ACTIVITY_BY_TASK_SQL,
      paramCount: 1,
      debounceMs: DEBOUNCE_SPACE_TASK_FEEDS_MS,
      mapRow: mapSpaceTaskActivityRow,
      buildScopeFilter: buildTaskScopeFilter,
      admit: admitSpaceTask,
    },
  ],
  [
    'spaceTaskMessages.byTask',
    {
      sql: SPACE_TASK_MESSAGES_BY_TASK_SQL,
      paramCount: 1,
      debounceMs: DEBOUNCE_SPACE_TASK_FEEDS_MS,
      mapRow: mapSpaceTaskMessageRow,
      buildScopeFilter: buildTaskScopeFilter,
      admit: admitSpaceTask,
    },
  ],
  [
    'spaceTaskMessages.byTask.compact',
    {
      sql: SPACE_TASK_MESSAGES_BY_TASK_COMPACT_SQL,
      paramCount: 2,
      debounceMs: DEBOUNCE_SPACE_TASK_FEEDS_MS,
      mapRow: mapSpaceTaskMessageRow,
      buildScopeFilter: buildTaskScopeFilter,
      defaultLastParam: MAX_SPACE_TASK_MESSAGES_COMPACT_WINDOW,
      admit: admitCompactTaskMessages,
    },
  ],
  [
    'spaceTaskActiveTurn.byTask',
    {
      sql: SPACE_TASK_ACTIVE_TURN_ENTRIES_BY_TASK_SQL,
      paramCount: 1,
      debounceMs: DEBOUNCE_SPACE_TASK_FEEDS_MS,
      mapRow: mapActiveTurnEntryRow,
      buildScopeFilter: buildTaskScopeFilter,
      admit: admitActiveTurn,
    },
  ],
  [
    'mcpEnablement.bySpace',
    {
      sql: MCP_ENABLEMENT_BY_SPACE_SQL,
      paramCount: 1,
      mapRow: mapMcpEnablementBySpaceRow,
      admit: admitSpace,
    },
  ],
  [
    'spaceWorkspaces.bySpace',
    {
      sql: SPACE_WORKSPACES_BY_SPACE_SQL,
      paramCount: 1,
      mapRow: mapSpaceWorkspaceRow,
      buildScopeFilter: buildSpaceWorkspacesScopeFilter,
      admit: admitSpace,
    },
  ],
  [
    'nodeExecutions.byRun',
    {
      sql: NODE_EXECUTIONS_BY_RUN_SQL,
      paramCount: 1,
    },
  ],
  [
    'spaceSessions.bySpace',
    {
      sql: SPACE_SESSIONS_BY_SPACE_SQL,
      paramCount: 1,
      debounceMs: DEBOUNCE_SPACE_SESSIONS_MS,
      mapRow: mapSpaceSessionRow,
      buildScopeFilter: buildSpaceSessionsScopeFilter,
      admit: admitSpace,
    },
  ],
]);
