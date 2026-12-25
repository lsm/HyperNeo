import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { PRESET_GENERAL_PROMPT, PRESET_PLANNER_PROMPT } from '@hyperneo/prompts';
import { getPresetAgentTemplates } from '../../../../../../space/src/agents/seed-agents.ts';
import { SpaceLongHorizonAgentRepository } from '../../../../../../space/src/storage/space-long-horizon-agent-repository.ts';
import { runMigration233 } from '../../../../../../space/src/storage/schema/m233-retire-pristine-seeded-worker-agents.ts';
import { Database } from '../../../../../src/storage/sqlite-compat.ts';
import { insertSpace } from '../../../helpers/space-agent-schema.ts';
import { createSpaceTables } from '../../../helpers/space-test-db.ts';

const M233_REVIEWER_PROMPT = readFileSync(
  new URL('fixtures/m233-reviewer-prompt.txt', import.meta.url),
  'utf8'
);

const M233_QA_PROMPT = readFileSync(
  new URL('fixtures/m233-qa-prompt.txt', import.meta.url),
  'utf8'
);

const RETIRED_PRESET_MIRRORS = [
  {
    name: 'General',
    handle: 'general',
    description:
      'General-purpose worker. Handles a wide range of tasks including coding, documentation, ' +
      'debugging, and analysis.',
    tools: [],
    customPrompt: PRESET_GENERAL_PROMPT,
  },
  {
    name: 'Planner',
    handle: 'planner',
    description:
      'Planning agent. Breaks down goals into actionable tasks and drafts implementation plans.',
    tools: [],
    customPrompt: PRESET_PLANNER_PROMPT,
  },
];

function createDb(): {
  db: Database;
  repo: SpaceLongHorizonAgentRepository;
  idsByName: Map<string, string>;
} {
  const db = new Database(':memory:');
  createSpaceTables(db);
  insertSpace(db);
  const repo = new SpaceLongHorizonAgentRepository(db);
  const presets = [
    ...getPresetAgentTemplates().map((preset) => {
      if (preset.handle === 'swe') return { ...preset, name: 'Coder', handle: 'coder' };
      if (preset.handle === 'reviewer') return { ...preset, customPrompt: M233_REVIEWER_PROMPT };
      if (preset.handle === 'qa') return { ...preset, customPrompt: M233_QA_PROMPT };
      return preset;
    }),
    ...RETIRED_PRESET_MIRRORS,
  ];
  const insertMirror = db.prepare(
    `INSERT INTO space_long_horizon_agents (
       id, space_id, handle, display_name, template_key, instructions,
       description, tool_permissions_json, created_at, updated_at
     ) VALUES (?, 'space-1', ?, ?, 'migration.legacy_space_agent', ?, ?, ?, 1, 1)`
  );
  for (const preset of presets) {
    insertMirror.run(
      `agent-${preset.handle}`,
      preset.handle,
      preset.name,
      preset.customPrompt,
      preset.description,
      preset.tools.length > 0 ? JSON.stringify({ tools: [...preset.tools] }) : '{}'
    );
  }
  return {
    db,
    repo,
    idsByName: new Map(presets.map((preset) => [preset.name, `agent-${preset.handle}`])),
  };
}

function insertCustomNamedCoder(db: Database): void {
  db.prepare(
    `INSERT INTO space_long_horizon_agents (
       id, space_id, handle, display_name, template_key, instructions,
       tool_permissions_json, description, created_at, updated_at
     ) VALUES ('agent-custom-coder', 'space-1', 'coder-agent-custom-coder', 'Coder',
       NULL, 'My own coder prompt', '{}', 'My own coder', 1, 1)`
  ).run();
}

function insertNodeWithAgents(db: Database, nodeId: string, config: string): void {
  db.prepare(
    `INSERT INTO space_workflows (
       id, space_id, name, created_at, updated_at
     ) VALUES ('workflow-${nodeId}', 'space-1', 'Workflow ${nodeId}', 1, 1)`
  ).run();
  db.prepare(
    `INSERT INTO space_workflow_nodes (
       id, workflow_id, name, config, created_at, updated_at
     ) VALUES (?, 'workflow-${nodeId}', 'Node', ?, 1, 1)`
  ).run(nodeId, config);
}

function insertPinnedRun(db: Database, runId: string, status: string, agents: unknown[]): void {
  db.prepare(
    `INSERT INTO space_workflows (
       id, space_id, name, created_at, updated_at
     ) VALUES ('workflow-${runId}', 'space-1', 'Workflow ${runId}', 1, 1)`
  ).run();
  db.prepare(
    `INSERT INTO space_workflow_definition_versions (
       workflow_id, version_hash, space_id, payload, source, created_at
     ) VALUES ('workflow-${runId}', 'hash-${runId}', 'space-1', ?, 'backfill', 1)`
  ).run(JSON.stringify({ nodes: [{ name: 'Node', agents }] }));
  db.prepare(
    `INSERT INTO space_workflow_runs (
       id, space_id, workflow_id, definition_version, title, status, created_at, updated_at
     ) VALUES (?, 'space-1', 'workflow-${runId}', 'hash-${runId}', 'Run', ?, 1, 1)`
  ).run(runId, status);
}

function remaining(repo: SpaceLongHorizonAgentRepository): string[] {
  return repo
    .listBySpaceId('space-1')
    .map((agent) => agent.displayName)
    .sort();
}

describe('migration 233: retire pristine seeded worker agents', () => {
  test('deletes all six pristine worker mirrors', () => {
    const { db, repo } = createDb();

    runMigration233(db);

    expect(remaining(repo)).toEqual([]);
    db.close();
  });

  test('retires a mirror whose handle carries repeated collision suffixes', () => {
    const { db, repo, idsByName } = createDb();
    const coderId = idsByName.get('Coder')!;
    db.prepare(`UPDATE space_long_horizon_agents SET handle = ? WHERE id = ?`).run(
      `coder-${coderId}-${coderId}`,
      coderId
    );

    runMigration233(db);

    expect(remaining(repo)).toEqual([]);
    db.close();
  });

  test('ignores junk agent entries and malformed node configs', () => {
    const { db, repo } = createDb();
    insertNodeWithAgents(db, 'node-junk', JSON.stringify({ agents: [null, 'garbage', 42] }));
    insertNodeWithAgents(db, 'node-bad-json', 'not-json-at-all');

    expect(() => runMigration233(db)).not.toThrow();
    expect(remaining(repo)).toEqual([]);
    db.close();
  });

  test('keeps customized and non-preset long-horizon agents', () => {
    const { db, repo, idsByName } = createDb();
    repo.update(idsByName.get('Coder')!, { instructions: 'My customized coder' });
    repo.create({
      spaceId: 'space-1',
      handle: 'personal',
      displayName: 'Personal',
      instructions: 'My agent',
    });

    runMigration233(db);

    expect(remaining(repo)).toEqual(['Coder', 'Personal']);
    db.close();
  });

  test('keeps mirrors customized outside the fingerprint', () => {
    const { db, repo, idsByName } = createDb();
    const qaPreset = getPresetAgentTemplates().find((preset) => preset.name === 'QA');
    repo.update(idsByName.get('Coder')!, { model: 'claude-sonnet-5' });
    repo.update(idsByName.get('General')!, { handle: 'my-renamed-general' });
    repo.update(idsByName.get('Planner')!, { sessionId: 'session-1' });
    repo.update(idsByName.get('Research')!, { thinkingLevel: 'medium' });
    repo.update(idsByName.get('Reviewer')!, { displayName: 'REVIEWER' });
    repo.update(idsByName.get('QA')!, {
      toolPermissions: { mode: 'restricted', tools: [...(qaPreset?.tools ?? [])] },
    });

    runMigration233(db);

    expect(remaining(repo)).toEqual(['Coder', 'General', 'Planner', 'QA', 'REVIEWER', 'Research']);
    db.close();
  });

  test('keeps a mirror whose raw tools array was extended', () => {
    const { db, repo, idsByName } = createDb();
    repo.update(idsByName.get('Coder')!, { toolPermissions: { tools: [42] } });

    runMigration233(db);

    expect(remaining(repo)).toEqual(['Coder']);
    db.close();
  });

  test('keeps a user-created agent that merely shares a preset name', () => {
    const { db, repo } = createDb();
    insertCustomNamedCoder(db);

    runMigration233(db);

    expect(remaining(repo)).toEqual(['Coder']);
    db.close();
  });

  test('keeps a pristine worker still referenced by a workflow slot', () => {
    const { db, repo, idsByName } = createDb();
    insertNodeWithAgents(
      db,
      'node-ref',
      JSON.stringify({ agents: [{ agentId: idsByName.get('Coder') }] })
    );

    runMigration233(db);

    expect(remaining(repo)).toEqual(['Coder']);
    db.close();
  });

  test('keeps a pristine worker referenced by any pinned run, terminal or not', () => {
    const { db, repo, idsByName } = createDb();
    insertPinnedRun(db, 'run-live', 'in_progress', [{ agentId: idsByName.get('Coder') }]);
    insertPinnedRun(db, 'run-done', 'done', [{ agentId: idsByName.get('General') }]);
    insertPinnedRun(db, 'run-cancelled', 'cancelled', [{ agentId: idsByName.get('Planner') }]);

    runMigration233(db);

    expect(remaining(repo)).toEqual(['Coder', 'General', 'Planner']);
    db.close();
  });

  test('keeps pristine workers that own durable resources', () => {
    const { db, repo, idsByName } = createDb();
    const [coderId, generalId, plannerId, researchId] = [
      'Coder',
      'General',
      'Planner',
      'Research',
    ].map((name) => idsByName.get(name)!);
    db.prepare(
      `INSERT INTO space_goals (
         id, space_id, title, description, status, type, priority, labels, metrics,
         summary, progress, next_steps, auto_trigger_next, pending_next_run, created_at, updated_at
       ) VALUES ('goal-1', 'space-1', 'Goal', '', 'active', 'one_shot', 'normal', '[]', '{}', '', 0, '[]', 0, 0, 1, 1)`
    ).run();
    db.prepare(
      `INSERT INTO evolution_scopes (
         id, space_id, kind, name, objective, metric_definitions_json, policy_json, created_at, updated_at
       ) VALUES ('scope-1', 'space-1', 'mission', 'Scope', 'Objective', '[]', '{}', 1, 1)`
    ).run();
    repo.assignGoal(coderId, 'goal-1');
    repo.assignEvolutionScope(generalId, 'scope-1');
    repo.createReminder({
      spaceId: 'space-1',
      agentId: plannerId,
      title: 'Reminder',
      triggerType: 'at',
      runAt: 1,
    });
    repo.createSubscription({
      spaceId: 'space-1',
      agentId: researchId,
      source: 'github',
      topic: 'pull_request.*',
    });

    runMigration233(db);

    expect(remaining(repo)).toEqual(['Coder', 'General', 'Planner', 'Research']);
    db.close();
  });

  test('keeps pristine workers with watchdog state', () => {
    const { db, repo, idsByName } = createDb();
    db.exec(`
      CREATE TABLE IF NOT EXISTS space_agent_inactivity_config (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        threshold_ms INTEGER,
        prompt TEXT,
        config_revision INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(space_id, agent_id),
        FOREIGN KEY (space_id) REFERENCES spaces(id) ON DELETE CASCADE,
        FOREIGN KEY (agent_id) REFERENCES space_long_horizon_agents(id) ON DELETE CASCADE
      )
    `);
    db.prepare(
      `INSERT INTO space_agent_inactivity_config (
         id, space_id, agent_id, enabled, config_revision, created_at, updated_at
       ) VALUES ('watchdog-1', 'space-1', ?, 1, 1, 1, 1)`
    ).run(idsByName.get('General')!);

    runMigration233(db);

    expect(remaining(repo)).toEqual(['General']);
    db.close();
  });
});
