import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { SpaceRepository } from '../../../packages/space/src/storage/space-repository.ts';
import { SpaceWorkflowRepository } from '../../../packages/space/src/storage/space-workflow-repository.ts';
import coreBaseline from '../../../packages/daemon/src/storage/schema/baseline-v041.json' with { type: 'json' };
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

// The Space GitHub tables as released migration 111 created them.
function createLegacySpaceGitHubTables(db: Database): void {
  db.exec(`
		CREATE TABLE IF NOT EXISTS space_github_watched_repos (
			id TEXT PRIMARY KEY,
			space_id TEXT NOT NULL,
			owner TEXT NOT NULL,
			repo TEXT NOT NULL,
			enabled INTEGER NOT NULL DEFAULT 1,
			webhook_enabled INTEGER NOT NULL DEFAULT 1,
			polling_enabled INTEGER NOT NULL DEFAULT 0,
			webhook_secret TEXT,
			last_webhook_at INTEGER,
			last_poll_at INTEGER,
			poll_cursor TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			UNIQUE(space_id, owner, repo)
		)
	`);
  db.exec(`
		CREATE TABLE IF NOT EXISTS space_github_events (
			id TEXT PRIMARY KEY,
			space_id TEXT NOT NULL,
			task_id TEXT,
			source TEXT NOT NULL CHECK(source IN ('webhook', 'polling')),
			delivery_id TEXT NOT NULL,
			event_type TEXT NOT NULL,
			action TEXT NOT NULL,
			repo_owner TEXT NOT NULL,
			repo_name TEXT NOT NULL,
			pr_number INTEGER NOT NULL,
			pr_url TEXT NOT NULL,
			actor TEXT NOT NULL,
			actor_type TEXT NOT NULL,
			body TEXT NOT NULL DEFAULT '',
			summary TEXT NOT NULL DEFAULT '',
			external_url TEXT NOT NULL DEFAULT '',
			external_id TEXT NOT NULL DEFAULT '',
			occurred_at INTEGER NOT NULL,
			dedupe_key TEXT NOT NULL,
			raw_payload TEXT NOT NULL,
			state TEXT NOT NULL DEFAULT 'received' CHECK(state IN ('received', 'processed', 'ignored', 'ambiguous', 'routed', 'delivered', 'failed')),
			matched_by TEXT,
			confidence TEXT,
			route_note TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			UNIQUE(space_id, dedupe_key)
		)
	`);
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_space_github_watched_repo_lookup ON space_github_watched_repos(owner, repo, enabled)`
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_space_github_events_task ON space_github_events(task_id, occurred_at)`
  );
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_space_github_events_repo ON space_github_events(space_id, repo_owner, repo_name, pr_number)`
  );
}

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const directory of ['workspace', 'bin', 'evidence']) mkdirSync(join(run, directory), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
globalThis.fetch = () => { throw new Error('External HTTP forbidden'); };

const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const config = {
  ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }),
  disableWorktrees: true,
};

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const model = { model: 'sonnet', provider: 'anthropic' };
const pool = [{ ...model, maxConcurrent: 1, weight: 1, thinkingLevel: 'THINK16K' }, { ...model, maxConcurrent: 2, weight: 1, thinkingLevel: null }];
const slot = { agentId: '', templateKey: 'fixture.thinking', name: 'Worker', ...model, thinkingLevel: 'think64k', modelPool: pool };
const settings = {
  thinkingLevel: 'AUTO',
  fallbackModels: [{ ...model, thinkingLevel: 'extra  high' }, model, { ...model, thinkingLevel: null }],
  desktopControlModels: [{ ...model, thinkingLevel: 'think24k' }],
  modelFallbackMap: { sonnet: [{ ...model, thinkingLevel: 'think8k' }] },
  neo: {
    preferences: { ...model, thinkingLevel: 'think48k', fallbacks: [{ ...model, thinkingLevel: 'unknown' }] },
    front: { enabled: false, model: { ...model, thinkingLevel: 'think32k', fallbacks: [{ ...model, thinkingLevel: 'think8k' }] } },
  },
};
const target = { ...model, verb: 'start', adapter: 'hyperneo', effort: 'extra  high' };
const nativeTarget = { ...target, adapter: 'claude-code', effort: 'think32k' };
const evidence: Record<string, unknown> = {};
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let transport: WebSocketClientTransport | undefined;
const start = async () => {
  app = await createDaemonApp({ config, verbose: false });
  assert.notEqual(app.server.port, 8399);
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  return app;
};
const stop = async () => {
  await transport?.close();
  transport = undefined;
  await app?.cleanup();
  app = undefined;
};

async function connect(port: number) {
  const hub = new MessageHub({ defaultSessionId: 'global' });
  transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${port}/ws`, autoReconnect: false,
    createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
  });
  hub.registerTransport(transport);
  await transport.connect();
  return hub;
}

if (process.argv.includes('--first-space')) {
  mkdirSync(join(run, 'data'));
  const db = new Database(config.dbPath);
  try {
    for (const sql of coreBaseline) db.exec(sql);
    createLegacySpaceGitHubTables(db);
    db.exec('CREATE TABLE migration_markers (key TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
    const mark = db.prepare('INSERT INTO migration_markers (key, applied_at) VALUES (?, 1)');
    for (let version = 1; version <= 238; version++) {
      mark.run(`migration_${String(version).padStart(3, '0')}`);
    }
  } finally {
    db.close();
  }
  try {
    const daemon = await start();
    const hub = await connect(daemon.server.port);
    const result = await hub.request<unknown[]>('space.listWithTasks', { summary: true });
    assert.deepEqual(result, []);
    const oldMarker = daemon.db.getDatabase().prepare(
      "SELECT applied_at FROM migration_markers WHERE key = 'migration_013'"
    ).get();
    writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify({ spaces: result, oldMarker }, null, 2));
    assert.deepEqual(oldMarker, { applied_at: 1 }, 'Historical migrations must stay marked as applied');
    console.log('PASS Space boots and lists no Spaces on a database with legacy GitHub tables');
  } finally {
    await stop();
  }
  process.exit(0);
}

try {
  const first = await start();
  const db = first.db.getDatabase();
  const space = new SpaceRepository(db).createSpace({ slug: 'thinking-fixture', name: 'Thinking fixture', workspacePath: join(run, 'workspace') });
  const workflow = new SpaceWorkflowRepository(db).createWorkflow({
    spaceId: space.id, name: 'Current workflow', nodes: [{ name: 'Start', agents: [] }],
  });
  const inherited = { ...slot, name: 'Inherit', thinkingLevel: null };
  const node = { ...workflow.nodes[0], agents: [slot, inherited] };
  const hooks = [{ id: 'pinned-hook', operation: 'fixture.action', description: 'Read the verified pin' }];
  const pending = { ...workflow, nodes: [node], hooks, templateSnapshots: {
    [slot.templateKey]: {
      key: slot.templateKey, handle: 'fixture', displayName: 'Fixture', description: 'Keep this snapshot', instructions: 'Keep these instructions',
      suggestedAutonomyLevel: 2, model: model.model, provider: model.provider, thinkingLevel: 'unknown', modelPool: pool, settingSources: null, tools: null, labels: [],
    },
  } };
  const oldPayload = JSON.stringify(pending);
  const oldPin = digest(oldPayload);
  const invalidPin = digest('Synthetic hash mismatch');
  const configWithLegacyLevel = { ...model, thinkingLevel: ' THINK24K ', maxTokens: 4096, temperature: 1 };
  const desktopControlChain = [{ ...model, thinkingLevel: 'THINK8K' }, model, { ...model, thinkingLevel: null }];
  db.transaction(() => {
    db.prepare('UPDATE global_settings SET settings = ?').run(JSON.stringify(settings));
    db.prepare(`INSERT INTO sessions (id, title, created_at, last_active_at, status, config, metadata)
      VALUES ('fixture-session','Fixture session','2026-01-01','2026-01-01','ended',?,?)`)
      .run(JSON.stringify(configWithLegacyLevel), JSON.stringify({ pendingModelSwitch: { ...model, thinkingLevel: 'extra  high' }, desktopControlChain, keep: 'session data' }));
    db.prepare(`INSERT INTO space_long_horizon_agents (id, space_id, handle, display_name, status, thinking_level, model_pool, created_at, updated_at)
      VALUES ('fixture-agent',?,'fixture-agent','Fixture agent','disabled','think48k',?,1,1)`).run(space.id, JSON.stringify(pool));
    db.prepare(`INSERT INTO space_agent_templates (key, space_id, handle, display_name, thinking_level, model_pool, created_at, updated_at)
      VALUES (? ,?,'fixture','Fixture template','auto',?,1,1)`).run(slot.templateKey, space.id, JSON.stringify(pool));
    db.prepare('UPDATE space_workflow_nodes SET config = ? WHERE id = ?').run(JSON.stringify({ agents: node.agents }), node.id);
    for (const pin of [oldPin, invalidPin]) {
      db.prepare(`INSERT INTO space_workflow_definition_versions (workflow_id, version_hash, space_id, payload, source, created_at)
        VALUES (?,?,?,?,'run_create',1)`).run(workflow.id, pin, space.id, oldPayload);
    }
    for (const [id, pin] of [['legacy-run', oldPin], ['second-legacy-run', oldPin], ['invalid-run', invalidPin]]) {
      db.prepare(`INSERT INTO space_workflow_runs (id, space_id, workflow_id, definition_version, title, status, created_at, updated_at)
        VALUES (?,?,?,?,'Fixture run','done',1,1)`).run(id, space.id, workflow.id, pin);
    }
    db.exec(`INSERT INTO neo_matters (id, session_id, title, request, status, created_at, updated_at)
      VALUES ('fixture-ask','fixture-session','Fixture ask','Keep the fixture closed','done',1,1);
      INSERT INTO neo_pack_preferences (pack, scope_kind, scope_key, key, value_json, set_by, set_at)
      VALUES ('coding','repo','example/project','write.effort','"think32k"','fixture',1);`);
    for (const [i, config] of [target, nativeTarget, { ...target, effort: 'auto' },
      { ...target, effort: 'unknown' }, { ...target, effort: null }, { ...model, adapter: 'hyperneo' }].entries()) {
      const id = `fixture-todo-${i}`;
      db.prepare(`INSERT INTO neo_todos (id, matter_id, position, title, done_when, state, created_at, updated_at)
        VALUES (?,'fixture-ask',?,'Fixture todo','Keep the fixture closed','done',1,1)`).run(id, i);
      db.prepare('INSERT INTO neo_todo_sessions (todo_id, target, actual_effort) VALUES (?,?,?)')
        .run(id, JSON.stringify(config), 'think32k');
    }
    db.exec("DELETE FROM migration_markers WHERE key = 'migration_566'");
    db.exec('CREATE TABLE neo_goals (planner TEXT, sink TEXT)');
  })();
  await stop();

  const observe = async () => {
    const daemon = await start();
    const db = daemon.db.getDatabase();
    const hub = await connect(daemon.server.port);
    const rpc = <T>(method: string, input: unknown) => hub.request<T>(method, input);
    const { settings: global } = await rpc<{ settings: { settings: Record<string, unknown> } }>('state.global.snapshot', {});
    const { session } = await rpc<{ session: { config: Record<string, unknown>; metadata: Record<string, unknown> } }>('session.get', { sessionId: 'fixture-session' });
    const { workflow: current } = await rpc<{ workflow: { nodes: { agents: unknown }[] } }>('spaceWorkflow.get', { id: workflow.id });
    const detail = await rpc<{ nodes: { agents: unknown }[] }>('operation.invoke', {
      name: 'workflow.get', input: { spaceId: space.id, workflowId: workflow.id },
    });
    const { agents, ...rest } = current.nodes[0];
    assert.deepEqual(detail.nodes[0].agents, agents);
    const hooksForRun = await rpc('spaceWorkflowRun.listHookStates', { runId: 'legacy-run' });
    const hooksForInvalid = await rpc('spaceWorkflowRun.listHookStates', { runId: 'invalid-run' });
    const versionRows = db.query<{ version_hash: string; payload: string; source: string }, [string]>(
      'SELECT version_hash, payload, source FROM space_workflow_definition_versions WHERE workflow_id = ? ORDER BY version_hash'
    ).all(workflow.id);
    const pins = db.query<{ definition_version: string }, []>(
      'SELECT definition_version FROM space_workflow_runs ORDER BY id'
    ).all().map((row) => row.definition_version);
    const readAgent = (table: string, filter: string) => db.prepare(
      `SELECT thinking_level, model_pool FROM ${table} WHERE ${filter}`
    ).get();
    return {
      settings: Object.fromEntries(Object.keys(settings).map((key) => [key, global.settings[key]])),
      session: { config: Object.fromEntries(Object.keys(configWithLegacyLevel).map((key) => [key, session.config[key]])), desktopControlChain: session.metadata.desktopControlChain, note: session.metadata.keep },
      current: { agents, ...rest }, hooksForRun, hooksForInvalid, versionRows, pins,
      agent: readAgent('space_long_horizon_agents', "id = 'fixture-agent'"),
      template: readAgent('space_agent_templates', "key = 'fixture.thinking'"),
      todos: db.prepare('SELECT target, actual_effort FROM neo_todo_sessions ORDER BY todo_id').all(),
      stage: db.prepare("SELECT value_json FROM neo_pack_preferences WHERE key = 'write.effort'").get(),
    };
  };
  const upgraded = await observe();
  evidence.upgraded = upgraded;
  assert.deepEqual(upgraded.settings, {
    thinkingLevel: 'off',
    fallbackModels: [{ ...model, thinkingLevel: 'xhigh' }, model, { ...model, thinkingLevel: null }],
    desktopControlModels: [{ ...model, thinkingLevel: 'high' }],
    modelFallbackMap: { sonnet: [{ ...model, thinkingLevel: 'low' }] },
    neo: {
      preferences: { ...model, thinkingLevel: 'max', fallbacks: [{ ...model, thinkingLevel: 'off' }] },
      front: { enabled: false, model: { ...model, thinkingLevel: 'xhigh', fallbacks: [{ ...model, thinkingLevel: 'low' }] } },
    },
  });
  assert.deepEqual(upgraded.session.config, { ...configWithLegacyLevel, thinkingLevel: 'high' });
  assert.deepEqual(upgraded.session.desktopControlChain, [{ ...model, thinkingLevel: 'low' }, model, { ...model, thinkingLevel: null }]);
  assert.equal(upgraded.session.note, 'session data');
  const canonicalPool = [{ ...pool[0], thinkingLevel: 'medium' }, pool[1]];
  const canonicalSlot = { ...slot, thinkingLevel: 'ultra', modelPool: canonicalPool };
  const canonicalInherited = { ...canonicalSlot, name: 'Inherit', thinkingLevel: null };
  assert.deepEqual(upgraded.current.agents, [canonicalSlot, canonicalInherited]);
  assert.deepEqual(upgraded.agent, { thinking_level: 'max', model_pool: JSON.stringify(canonicalPool) });
  assert.deepEqual(upgraded.template, { thinking_level: 'off', model_pool: JSON.stringify(canonicalPool) });
  assert.deepEqual(upgraded.todos, [{ ...target, effort: 'xhigh' }, nativeTarget, { ...target, effort: 'auto' },
    { ...target, effort: 'unknown' }, { ...target, effort: null }, { ...model, adapter: 'hyperneo' }]
    .map((entry) => ({ target: JSON.stringify(entry), actual_effort: 'think32k' })));
  assert.deepEqual(upgraded.stage, { value_json: '"think32k"' });
  assert.deepEqual(upgraded.hooksForRun, { hookStates: [], hooks });
  assert.deepEqual(upgraded.hooksForInvalid, { hookStates: [], hooks: [] });
  const backfills = upgraded.versionRows.filter((row) => row.source === 'backfill' && JSON.parse(row.payload).templateSnapshots);
  assert.equal(backfills.length, 1);
  const [backfill] = backfills;
  assert.equal(digest(backfill.payload), backfill.version_hash);
  assert.deepEqual(upgraded.pins, [invalidPin, backfill.version_hash, backfill.version_hash]);
  for (const pin of [oldPin, invalidPin]) {
    assert.equal(upgraded.versionRows.find((row) => row.version_hash === pin)?.payload, oldPayload);
  }
  const rewritten = JSON.parse(backfill.payload);
  assert.deepEqual(rewritten.nodes[0].agents, [canonicalSlot, canonicalInherited]);
  assert.deepEqual(rewritten.templateSnapshots[slot.templateKey], { ...pending.templateSnapshots[slot.templateKey], thinkingLevel: 'off', modelPool: canonicalPool });
  await stop();
  assert.deepEqual(await observe(), upgraded);
  evidence.restartUnchanged = true;
  console.log('PASS legacy Settings, sessions, todo targets, Space agents and workflows, verified immutable pins and restart');
} finally {
  await stop();
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
}
