import type { SpaceWorkflow } from '@hyperneo/shared';
import superpipe, { type PipelineAPI } from 'superpipe';
import { asRecord } from '../../../../daemon/src/lib/record.ts';
import { schemaTableExists } from '../../../../daemon/src/storage/schema/extensions.ts';
import {
  editJson,
  level,
  rewriteJson,
  rewriteLevel,
  rewriteLevels,
} from '../../../../daemon/src/storage/schema/m566-thinking-levels.ts';
import type { Database } from '../../../../daemon/src/storage/sqlite-compat.ts';
import {
  computeDefinitionVersion,
  verifyDefinitionVersion,
} from '../../workflows/definition-hash.ts';
import { SpaceWorkflowDefinitionVersionRepository } from '../space-workflow-definition-version-repository.ts';

function rewriteSlot(value: unknown): void {
  rewriteLevel(value);
  rewriteLevels(asRecord(value)?.modelPool);
}

function rewriteNode(value: unknown): void {
  const agents = asRecord(value)?.agents;
  if (Array.isArray(agents)) agents.forEach(rewriteSlot);
}

function rewriteAgentTable(db: Database, table: string): void {
  const columns = db
    .query<{ name: string }, [string]>(
      "SELECT name FROM pragma_table_info(?) WHERE name IN ('thinking_level', 'model_pool')"
    )
    .all(table);
  if (columns.some(({ name }) => name === 'thinking_level')) {
    const rows = db.query<{ row: number; value: string }, []>(
      `SELECT rowid AS row, thinking_level AS value FROM ${table} WHERE thinking_level IS NOT NULL`
    );
    const update = db.prepare(`UPDATE ${table} SET thinking_level = ? WHERE rowid = ?`);
    for (const { row, value } of rows.iterate()) {
      const rewritten = level(value);
      if (rewritten !== value) update.run(rewritten, row);
    }
  }
  if (columns.some(({ name }) => name === 'model_pool'))
    rewriteJson(db, table, 'model_pool', rewriteLevels);
}

function rewriteDefinition(value: unknown): void {
  const workflow = asRecord(value);
  if (!Array.isArray(workflow?.nodes)) return;
  workflow.nodes.forEach(rewriteNode);
  Object.values(asRecord(workflow.templateSnapshots) ?? {}).forEach(rewriteSlot);
}

function rewritePins(db: Database): void {
  const rows = db.query<
    {
      workflow_id: string;
      space_id: string;
      version_hash: string;
      payload: string;
    },
    []
  >(`SELECT v.workflow_id, v.space_id, v.version_hash, v.payload
    FROM (SELECT DISTINCT workflow_id, definition_version FROM space_workflow_runs
          WHERE definition_version IS NOT NULL) r
    JOIN space_workflow_definition_versions v
      ON v.workflow_id = r.workflow_id AND v.version_hash = r.definition_version`);
  const versions = new SpaceWorkflowDefinitionVersionRepository(db);
  const repoint = db.prepare(
    'UPDATE space_workflow_runs SET definition_version = ? WHERE workflow_id = ? AND definition_version = ?'
  );
  const createdAt = Date.now();
  for (const row of rows.all()) {
    if (!verifyDefinitionVersion(row.payload, row.version_hash)) continue;
    const rewritten = editJson(row.payload, rewriteDefinition);
    if (rewritten === undefined) continue;
    const { versionHash, payload } = computeDefinitionVersion(
      JSON.parse(rewritten) as SpaceWorkflow
    );
    versions.appendVersion({
      workflowId: row.workflow_id,
      spaceId: row.space_id,
      versionHash,
      payload,
      source: 'backfill',
      createdAt,
    });
    repoint.run(versionHash, row.workflow_id, row.version_hash);
  }
}

function rewriteAgents(db: Database): void {
  for (const table of ['space_agents', 'space_agent_templates', 'space_long_horizon_agents']) {
    rewriteAgentTable(db, table);
  }
}

function rewriteWorkflows(db: Database): void {
  if (schemaTableExists(db, 'space_workflow_nodes'))
    rewriteJson(db, 'space_workflow_nodes', 'config', rewriteNode);
  if (schemaTableExists(db, 'space_workflow_runs')) rewritePins(db);
}

const rewriteSpaceThinking = (
  superpipe({})('database.migrate.space-thinking-levels') as PipelineAPI
)
  .input(['db'])
  .pipe(rewriteAgents, 'db', 'agents')
  .pipe(rewriteWorkflows, 'db', 'workflows')
  .end('workflows') as (db: Database) => void;

export function runSpaceMigration566(db: Database): void {
  db.transaction(() => rewriteSpaceThinking(db))();
}
