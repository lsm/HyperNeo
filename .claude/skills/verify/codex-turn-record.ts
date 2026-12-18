import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { WorkTurnFact } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { neoFolder } from '../../../packages/daemon/src/lib/neo/folder.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { WorkTurnRepository } from '../../../packages/daemon/src/storage/repositories/work-turn-repository.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
const codexHome = join(run, 'home/.codex');
for (const dir of [codexHome, join(run, 'data'), join(run, 'project'), join(run, 'evidence')])
  mkdirSync(dir, { recursive: true });

const base = Date.now() - 600_000;
const stamp = (second: number) => new Date(base + second * 1000).toISOString();
const line = (second: number, type: string, payload: object) =>
  `${JSON.stringify({ timestamp: stamp(second), type, payload })}\n`;
const started = (second: number, turn: string) =>
  line(second, 'event_msg', { type: 'task_started', turn_id: turn });
const completed = (second: number, turn: string, text: string) =>
  line(second, 'event_msg', { type: 'task_complete', turn_id: turn, last_agent_message: text });
const said = (second: number, id: string, text: string) =>
  line(second, 'response_item', {
    type: 'message',
    id,
    role: 'user',
    content: [{ type: 'input_text', text }],
  });
const ran = (second: number, output: string) =>
  line(second, 'response_item', { type: 'function_call_output', call_id: 'c', output });
const context = (second: number, turn: string) =>
  line(second, 'turn_context', { turn_id: turn, model: 'fixture-model' });
const usage = (
  second: number,
  turn: string,
  response: string,
  input: number,
  output: number,
  turnTotals?: { input_tokens: number; cached_input_tokens: number; cache_write_input_tokens: number; output_tokens: number },
  model?: string
) =>
  line(second, 'token_usage_record', {
    turn_id: turn,
    root_turn_id: turn,
    response_id: response,
    model,
    usage: { input_tokens: input, cached_input_tokens: 20, cache_write_input_tokens: 10, output_tokens: output },
    turn_token_usage: turnTotals,
  });

const rollout = join(run, 'data/rollout.jsonl');
writeFileSync(
  rollout,
  [
    started(1, 'big-turn'),
    context(1, 'big-turn'),
    said(2, 'input-big', 'Open a PR'),
    usage(2, 'big-turn', 'response-a', 100, 5, {
      input_tokens: 100, cached_input_tokens: 20, cache_write_input_tokens: 10, output_tokens: 5,
    }),
    ran(3, 'https://github.com/o/r/pull/1'),
    ran(4, 'x'.repeat(6 * 1024 * 1024)),
    usage(4, 'big-turn', 'response-b', 130, 7),
    usage(4, 'big-turn', 'response-b', 130, 7, {
      input_tokens: 230, cached_input_tokens: 40, cache_write_input_tokens: 20, output_tokens: 12,
    }),
    usage(4, 'big-turn', 'response-a', 100, 5),
    usage(4, 'unrelated-turn', 'response-other', 400, 50),
    completed(5, 'big-turn', 'Opened https://github.com/o/r/pull/1'),
    started(6, 'mention-turn'),
    said(7, 'input-mention', 'Look at https://github.com/o/r/pull/9'),
    completed(8, 'mention-turn', 'Nothing to change.'),
    started(9, 'aborted-turn'),
    said(10, 'input-aborted', 'Try again'),
    ran(11, 'https://github.com/o/r/pull/2'),
    line(12, 'event_msg', { type: 'turn_aborted', turn_id: 'aborted-turn', reason: 'interrupted' }),
    started(13, 'no-input-turn'),
    context(13, 'no-input-turn'),
    said(14, 'env', '<environment_context>x</environment_context>'),
    usage(14, 'no-input-turn', 'response-gap', 80, 7, {
      input_tokens: 120, cached_input_tokens: 30, cache_write_input_tokens: 15, output_tokens: 9,
    }),
    usage(14, 'no-input-turn', 'response-no-totals', 50, 2),
    completed(15, 'no-input-turn', 'Continued.'),
    started(16, 'shared-turn'),
    said(17, 'input-a', 'First'),
    said(18, 'input-b', 'Steered in'),
    completed(19, 'shared-turn', 'Both done.'),
    started(20, 'unreadable-turn'),
    context(20, 'unreadable-turn'),
    usage(20, 'unreadable-turn', 'response-partial', 60, 1),
    '{broken\n',
    completed(21, 'unreadable-turn', 'Done.'),
    started(22, 'running-turn'),
    ran(23, 'https://example.com/not-finished'),
  ].join('')
);
const codex = new Database(join(codexHome, 'state_5.sqlite'));
codex.exec(
  'CREATE TABLE projects (id TEXT PRIMARY KEY,name TEXT,updated_at_ms INTEGER); CREATE TABLE project_roots (project_id TEXT,position INTEGER,path TEXT); CREATE TABLE threads (id TEXT PRIMARY KEY,name TEXT,title TEXT,first_user_message TEXT,cwd TEXT,source TEXT,archived INTEGER,updated_at_ms INTEGER,rollout_path TEXT,git_branch TEXT)'
);
codex.prepare("INSERT INTO projects VALUES ('p','synthetic',1)").run();
codex.prepare("INSERT INTO project_roots VALUES ('p',0,?)").run(join(run, 'project'));
codex
  .prepare("INSERT INTO threads VALUES ('synthetic','synthetic','','',?,'vscode',0,?,?,NULL)")
  .run(join(run, 'project'), Date.now(), rollout);

const root = 'neo:10000000-0000-4000-8000-000000009880';
const ref = { adapter: 'codex-desktop', id: 'synthetic' };
const dbPath = join(run, 'data/daemon.db');
const startDaemon = () =>
  createDaemonApp({
    config: getConfig({ port: 0, host: '127.0.0.1', dbPath }),
    verbose: false,
  });
const app = await startDaemon();
assert.notEqual(app.server.port, 8399);
const hub = new MessageHub({ defaultSessionId: 'global' });
const socket = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: createLocalSocket,
});
hub.registerTransport(socket);
const evidence: Record<string, unknown> = { daemonPort: app.server.port };
const refresh = async () => {
  const job = app.jobQueue.enqueue({
    queue: 'neo.work.driver.refresh',
    payload: { scope: 'neo' },
    runAt: Date.now(),
  });
  const deadline = performance.now() + 25000;
  while (performance.now() < deadline) {
    const current = app.jobQueue.getJob(job.id)!;
    if (current.status === 'completed') return;
    assert.notEqual(current.status, 'dead', JSON.stringify(current));
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error('driver refresh did not complete');
};
try {
  const db = app.db.getDatabase();
  const now = new Date().toISOString();
  await app.db.createSession({
    id: root,
    title: 'Synthetic Neo',
    workspacePath: neoFolder(),
    createdAt: now,
    lastActiveAt: now,
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: {
      messageCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalCost: 0,
      toolCallCount: 0,
    },
  });
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const turns = new WorkTurnRepository(db);
  const touch = () =>
    codex.prepare("UPDATE threads SET updated_at_ms = ? WHERE id = 'synthetic'").run(Date.now());

  await refresh();
  assert.deepEqual(turns.list(ref), [], 'a running worker is not read');

  appendFileSync(rollout, completed(24, 'running-turn', 'Finished.'));
  touch();
  await refresh();
  const recorded = turns.list(ref);
  evidence.recorded = recorded;
  assert.deepEqual(
    recorded.map((turn) => [turn.id, turn.ended, turn.inputs, turn.urls, turn.complete]),
    [
      ['big-turn', 'completed', ['input-big'], ['https://github.com/o/r/pull/1'], true],
      ['mention-turn', 'completed', ['input-mention'], [], true],
      ['aborted-turn', 'aborted', ['input-aborted'], ['https://github.com/o/r/pull/2'], true],
      ['no-input-turn', 'completed', [], [], true],
      ['shared-turn', 'completed', ['input-a', 'input-b'], [], true],
      ['unreadable-turn', 'completed', [], [], false],
      ['running-turn', 'completed', [], ['https://example.com/not-finished'], true],
    ]
  );
  const bigUsage = {
    models: [{ model: 'fixture-model', rounds: 2, input: 170, cacheRead: 40, cacheWrite: 20, output: 12 }],
    context: { first: 100, peak: 130, last: 130 },
    usageComplete: true,
  };
  assert.deepEqual(recorded[0].usage, bigUsage);
  assert.equal(recorded[1].usage, undefined);
  assert.deepEqual(recorded[3].usage, {
    models: [{ model: 'fixture-model', rounds: 2, input: 70, cacheRead: 40, cacheWrite: 20, output: 9 }],
    context: { first: 80, peak: 80, last: 50 },
    usageComplete: false,
  });
  assert.equal(recorded[5].usage?.usageComplete, false);
  await socket.connect();
  const page = await hub.request<{ ok: true; value: { turns: WorkTurnFact[] } }>('operation.invoke', {
    name: 'work.turns',
    input: { ref, limit: 1 },
  });
  assert.equal(page.ok, true);
  assert.deepEqual(page.value.turns[0].usage, bigUsage);

  const compactTurn = (second: number, turn: string, model?: string) =>
    started(second, turn) +
    usage(second + 1, turn, `response-${turn}`, 50, 3, {
      input_tokens: 50, cached_input_tokens: 20, cache_write_input_tokens: 10, output_tokens: 3,
    }, model) +
    line(second + 2, 'compacted', { message: '', replacement_history: [] }) +
    context(second + 3, turn) +
    completed(second + 4, turn, '');

  appendFileSync(
    rollout,
    started(25, 'next-turn') +
      context(25, 'next-turn') +
      usage(25, 'next-turn', 'response-c', 40, 2) +
      completed(26, 'next-turn', 'https://github.com/o/r/pull/3') +
      compactTurn(27, 'compaction-with-model', 'compaction-model') +
      compactTurn(32, 'compaction-without-model')
  );
  touch();
  await refresh();
  const next = turns.list(ref);
  assert.equal(next.length, 10, 'the next read continues from where the last one stopped');
  assert.deepEqual(next[7].urls, ['https://github.com/o/r/pull/3']);
  assert.deepEqual(next[7].usage, {
    models: [{ model: 'fixture-model', rounds: 1, input: 10, cacheRead: 20, cacheWrite: 10, output: 2 }],
    context: { first: 40, peak: 40, last: 40 },
    usageComplete: true,
  });
  evidence.afterAppend = next[7];
  const refreshed = await hub.request<{ ok: true; value: { turns: WorkTurnFact[] } }>(
    'operation.invoke',
    { name: 'work.turns', input: { ref, limit: 10 } }
  );
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.value.turns.length, 10);
  const compactionWithModel = refreshed.value.turns.find(({ id }) => id === 'compaction-with-model');
  const compactionWithoutModel = refreshed.value.turns.find(({ id }) => id === 'compaction-without-model');
  evidence.compaction = [compactionWithModel, compactionWithoutModel];
  assert.equal(compactionWithoutModel?.ended, 'completed');
  assert.equal(compactionWithoutModel?.usage, undefined);
  assert.equal(compactionWithModel?.ended, 'completed');
  assert.deepEqual(compactionWithModel?.usage, {
    models: [{ model: 'compaction-model', rounds: 1, input: 20, cacheRead: 20, cacheWrite: 10, output: 3 }],
    context: { first: 50, peak: 50 },
    usageComplete: true,
  });
  evidence.verified = true;
  console.log('PASS: work.turns returned 10 turns with final context from the last distinct response, none after a compaction, complete usage for compaction with a model, and absent usage for compaction without one');
} finally {
  await socket.close();
  hub.cleanup();
  codex.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
}

const interrupted = new Database(dbPath);
try {
  interrupted.exec('PRAGMA busy_timeout = 10000');
  const removed = interrupted
    .prepare('DELETE FROM migration_markers WHERE key = ?')
    .run('migration_577');
  assert.equal(removed.changes, 1);
} finally {
  interrupted.close();
}

const restarted = await startDaemon();
try {
  const db = restarted.db.getDatabase();
  const marker = db.prepare('SELECT key FROM migration_markers WHERE key = ?').get('migration_577');
  assert.deepEqual(marker, { key: 'migration_577' });
  const rows = new WorkTurnRepository(db).list(ref);
  assert.equal(rows.length, 10);
  assert.deepEqual(rows.slice(0, 7), evidence.recorded);
  assert.deepEqual(rows[7], evidence.afterAppend);
  assert.deepEqual(rows.slice(8), evidence.compaction);
  evidence.migrationRetried = true;
  console.log('PASS: restart restored the migration marker and preserved all 10 turns and their usage');
} finally {
  await restarted.cleanup();
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
}
