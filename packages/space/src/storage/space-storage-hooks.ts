import type { PromptProvenanceInit } from '../../../daemon/src/lib/agent/agent-session.ts';
import type { Database } from '../../../daemon/src/storage/sqlite-compat.ts';
import type { ExtensionToolDefaults } from '../../../daemon/src/storage/schema/extensions.ts';
import { SpaceWorkflowRepository } from './space-workflow-repository.ts';

export const SPACE_TOOL_DEFAULTS: ExtensionToolDefaults = {
  table: 'spaces',
  idColumn: 'id',
  column: 'config',
  updatedAtColumn: 'updated_at',
  updatedAt: Date.now,
};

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
