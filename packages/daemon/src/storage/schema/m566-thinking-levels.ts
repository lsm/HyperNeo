import { decodeLegacyThinking } from '@hyperneo/shared/thinking';
import type { SpaceWorkflow } from '@hyperneo/shared';
import superpipe, { type PipelineAPI } from 'superpipe';
import { asRecord } from '../../lib/record.ts';
import {
  computeDefinitionVersion,
  verifyDefinitionVersion,
} from '../../lib/workflows/definition-version.ts';
import { SpaceWorkflowDefinitionVersionRepository } from '../repositories/space-workflow-definition-version-repository.ts';
import type { Database } from '../sqlite-compat.ts';

type JsonEdit = (value: unknown) => void;

const level = (value: string) => decodeLegacyThinking(value, 'level') ?? 'off';
const effort = (value: string) => decodeLegacyThinking(value, 'effort') ?? value;

function rewriteLevel(value: unknown): void {
  const record = asRecord(value);
  if (typeof record?.thinkingLevel === 'string') record.thinkingLevel = level(record.thinkingLevel);
}

function rewriteEffort(value: unknown): void {
  const record = asRecord(value);
  if (typeof record?.effort === 'string') record.effort = effort(record.effort);
}

function rewriteTarget(value: unknown): void {
  if (asRecord(value)?.adapter === 'hyperneo') rewriteEffort(value);
}

function rewriteLevels(value: unknown): void {
  if (Array.isArray(value)) value.forEach(rewriteLevel);
}

function rewriteSlot(value: unknown): void {
  rewriteLevel(value);
  rewriteLevels(asRecord(value)?.modelPool);
}

function rewriteNode(value: unknown): void {
  const agents = asRecord(value)?.agents;
  if (Array.isArray(agents)) agents.forEach(rewriteSlot);
}

function rewritePreference(value: unknown): void {
  rewriteLevel(value);
  rewriteLevels(asRecord(value)?.fallbacks);
}

function rewriteSettings(value: unknown): void {
  rewriteLevel(value);
  const settings = asRecord(value);
  rewriteLevels(settings?.fallbackModels);
  rewriteLevels(settings?.desktopControlModels);
  Object.values(asRecord(settings?.modelFallbackMap) ?? {}).forEach(rewriteLevels);
  const neo = asRecord(settings?.neo);
  rewritePreference(neo?.preferences);
  rewritePreference(asRecord(neo?.front)?.model);
}

function editJson(raw: string, edit: JsonEdit): string | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const before = JSON.stringify(value);
  edit(value);
  const after = JSON.stringify(value);
  return before === after ? undefined : after;
}

function tableExists(db: Database, table: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table);
}

function rewriteJson(db: Database, table: string, column: string, edit: JsonEdit): void {
  const rows = db.query<{ row: number; raw: string }, []>(
    `SELECT rowid AS row, ${column} AS raw FROM ${table} WHERE ${column} IS NOT NULL`
  );
  const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
  for (const { row, raw } of rows.iterate()) {
    const rewritten = editJson(raw, edit);
    if (rewritten !== undefined) update.run(rewritten, row);
  }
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

function rewriteSessionsAndSettings(db: Database): void {
  if (tableExists(db, 'sessions')) {
    rewriteJson(db, 'sessions', 'config', rewriteLevel);
    rewriteJson(db, 'sessions', 'metadata', (value) => {
      const metadata = asRecord(value);
      rewriteLevel(metadata?.pendingModelSwitch);
      rewriteLevels(metadata?.desktopControlChain);
    });
  }
  if (tableExists(db, 'global_settings'))
    rewriteJson(db, 'global_settings', 'settings', rewriteSettings);
}

function rewriteGoalsAndTodos(db: Database): void {
  rewriteJson(db, 'neo_goals', 'planner', rewriteEffort);
  rewriteJson(db, 'neo_goals', 'sink', (value) =>
    rewriteTarget(asRecord(asRecord(value)?.settings)?.target)
  );
  rewriteJson(db, 'neo_todo_sessions', 'target', rewriteTarget);
}

function rewriteWorkflows(db: Database): void {
  if (tableExists(db, 'space_workflow_nodes'))
    rewriteJson(db, 'space_workflow_nodes', 'config', rewriteNode);
  if (tableExists(db, 'space_workflow_runs')) rewritePins(db);
}

const rewriteSavedThinking = (superpipe({})('database.migrate.thinking-levels') as PipelineAPI)
  .input(['db'])
  .pipe(rewriteAgents, 'db', 'agents')
  .pipe(rewriteSessionsAndSettings, 'db', 'sessionsAndSettings')
  .pipe(rewriteGoalsAndTodos, 'db', 'goalsAndTodos')
  .pipe(rewriteWorkflows, 'db', 'workflows')
  .end('workflows') as (db: Database) => void;

export function runMigration566(db: Database): void {
  db.transaction(() => rewriteSavedThinking(db))();
}
