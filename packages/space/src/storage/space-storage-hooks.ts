import type { PromptProvenanceInit } from '../../../daemon/src/lib/agent/agent-session.ts';
import type { Database } from '../../../daemon/src/storage/sqlite-compat.ts';
import {
  type ExtensionMessageTasks,
  type ExtensionSessionCondition,
  type ExtensionToolDefaults,
  schemaTableExists,
} from '../../../daemon/src/storage/schema/extensions.ts';
import { SpaceWorkflowRepository } from './space-workflow-repository.ts';

export const SPACE_TOOL_DEFAULTS: ExtensionToolDefaults = {
  table: 'spaces',
  idColumn: 'id',
  column: 'config',
  updatedAtColumn: 'updated_at',
  updatedAt: Date.now,
};

export const SPACE_MESSAGE_TASKS: ExtensionMessageTasks = {
  table: 'space_tasks',
  columns: ['id', 'space_id', 'task_number', 'status', 'completed_at', 'updated_at'],
};

export const SPACE_OWNED_SESSIONS: ExtensionSessionCondition = {
  table: 'spaces',
  where: `EXISTS (SELECT 1 FROM direct_task_session_provenance p WHERE p.session_id = s.id)
    OR EXISTS (SELECT 1 FROM node_executions e WHERE e.agent_session_id = s.id)
    OR EXISTS (SELECT 1 FROM space_long_horizon_agents a
      WHERE a.session_id = s.id OR a.session_id = s.parent_id)`,
};

export const SPACE_ENDED_TASK_SESSIONS: ExtensionSessionCondition = {
  table: 'space_tasks',
  where: `EXISTS (
      SELECT 1 FROM space_tasks t
      WHERE t.status IN ('done', 'cancelled', 'archived')
        AND (t.id = s.task_id OR t.task_agent_session_id = s.id
          OR s.id LIKE ('space:%:task:' || t.id || ':%'))
    ) AND COALESCE(s.type, 'worker') NOT IN ('room_chat', 'space_chat', 'spaces_global')`,
};

export function spaceOwnsWorkspace(db: Database, spaceId: string, path: string): boolean {
  if (!schemaTableExists(db, 'space_workspaces') || !schemaTableExists(db, 'spaces')) return true;
  return !!db
    .prepare(
      `SELECT 1 FROM space_workspaces WHERE space_id = ?1 AND path = ?2
       UNION ALL
       SELECT 1 FROM spaces WHERE id = ?1 AND workspace_path = ?2
       LIMIT 1`
    )
    .get(spaceId, path);
}

export function spaceSlotSkillVetoes(db: Database, provenance: PromptProvenanceInit): string[] {
  if (!provenance.workflowRunId || !provenance.nodeId) return [];
  const run = db
    .prepare('SELECT workflow_id, definition_version FROM space_workflow_runs WHERE id = ?')
    .get(provenance.workflowRunId) as {
    workflow_id: string;
    definition_version: string | null;
  } | null;
  const workflow = run
    ? new SpaceWorkflowRepository(db).getWorkflowForRun({
        workflowId: run.workflow_id,
        definitionVersion: run.definition_version,
      })
    : null;
  const slot = workflow?.nodes
    .find((node) => node.id === provenance.nodeId)
    ?.agents.find(
      (agent) => agent.name === provenance.agentName || agent.agentId === provenance.agentId
    );
  return slot?.disabledSkillIds ?? [];
}
