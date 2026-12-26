import type { ExtensionInventorySource } from '../../../daemon/src/storage/schema/extensions.ts';

export const SPACE_INVENTORY_SOURCES: readonly ExtensionInventorySource[] = [
  {
    kind: 'space',
    table: 'spaces',
    query: `SELECT id, name, CASE WHEN status = 'archived' THEN status
      WHEN stopped = 1 THEN 'stopped' WHEN paused = 1 THEN 'paused' ELSE status END AS status,
      updated_at AS updatedAt, workspace_path AS workspacePath FROM spaces`,
    visible: "status != 'archived'",
  },
  {
    kind: 'task',
    table: 'space_tasks',
    query: `SELECT id, title AS name, status, updated_at AS updatedAt,
      workspace_path AS workspacePath, space_id AS spaceId, archived_at AS archivedAt,
      workflow_run_id AS workflowRunId, task_agent_session_id AS sessionId,
      goal_id AS goalId, evolution_scope_id AS evolutionScopeId FROM space_tasks`,
    visible: "archivedAt IS NULL AND status != 'archived'",
  },
  {
    kind: 'agent',
    table: 'space_long_horizon_agents',
    query: `SELECT id, display_name AS name, status, updated_at AS updatedAt,
      space_id AS spaceId, session_id AS sessionId FROM space_long_horizon_agents`,
    visible: "status != 'archived'",
  },
  {
    kind: 'workflow',
    table: 'space_workflows',
    query: `SELECT id, name, CASE WHEN disabled = 1 THEN 'disabled' ELSE 'enabled' END AS status,
      updated_at AS updatedAt, space_id AS spaceId FROM space_workflows`,
    visible: '1 = 1',
  },
  {
    kind: 'workflow_run',
    table: 'space_workflow_runs',
    query: `SELECT id, title AS name, status, updated_at AS updatedAt,
      space_id AS spaceId, workflow_id AS workflowId FROM space_workflow_runs`,
    visible: '1 = 1',
  },
  {
    kind: 'goal',
    table: 'space_goals',
    query: `SELECT id, title AS name, status, updated_at AS updatedAt,
      workspace_path AS workspacePath, space_id AS spaceId FROM space_goals`,
    visible: "status != 'archived'",
  },
  {
    kind: 'evolution_scope',
    table: 'evolution_scopes',
    query: `SELECT id, name, NULL AS status, updated_at AS updatedAt,
      space_id AS spaceId, space_goal_id AS goalId, parent_scope_id AS evolutionScopeId
      FROM evolution_scopes`,
    visible: '1 = 1',
  },
];
