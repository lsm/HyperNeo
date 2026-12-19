import assert from 'node:assert/strict';
import { copyFileSync, appendFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { syntheticCodexDesktop } from './codex-desktop-peer.ts';
import { neoFolder } from '../../../packages/daemon/src/lib/neo/folder.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { WorkTurnRepository } from '../../../packages/daemon/src/storage/repositories/work-turn-repository.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const afterTimeout = process.argv[2] === '--after-timeout';
const nowMs = Date.now;
let offset = 0;
if (afterTimeout) Date.now = () => nowMs() + offset;
const sweep = process.argv[2] === '--sweep-first';
const missing = process.argv[2] === '--missing-rollout';
const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
const codexHome = join(run, 'home/.codex');
for (const dir of [codexHome, join(run, 'data'), join(run, 'project'), join(run, 'evidence')])
  mkdirSync(dir, { recursive: true });

assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
const rollout = join(run, 'data/rollout.jsonl');
const append = (type: string, payload: object) =>
  appendFileSync(rollout, JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\n');
const event = (type: string, turn_id: string) => append('event_msg', { type, turn_id });
writeFileSync(rollout, '');
const actions: string[] = [];
const compacting = Promise.withResolvers<void>();
const stopPeer = await syntheticCodexDesktop(run, {
  compact() {
    actions.push('compact');
    event('task_started', 'summary');
    if (afterTimeout) offset = 181_000;
    compacting.resolve();
  },
  interrupt() {
    actions.push('interrupt');
    if (missing) renameSync(rollout, rollout + '.moved');
    else event('turn_aborted', 'summary');
  },
  start(request) {
    actions.push(request.params.turnStart.request.input[0].text);
    return 'next';
  },
});
const codex = new Database(join(codexHome, 'state_5.sqlite'));
codex.exec(
  'CREATE TABLE projects (id TEXT PRIMARY KEY,name TEXT,updated_at_ms INTEGER); CREATE TABLE project_roots (project_id TEXT,position INTEGER,path TEXT); CREATE TABLE threads (id TEXT PRIMARY KEY,name TEXT,title TEXT,first_user_message TEXT,cwd TEXT,source TEXT,archived INTEGER,updated_at_ms INTEGER,rollout_path TEXT,git_branch TEXT)'
);
codex.prepare("INSERT INTO projects VALUES ('p','synthetic',1)").run();
codex.prepare("INSERT INTO project_roots VALUES ('p',0,?)").run(join(run, 'project'));
codex
  .prepare("INSERT INTO threads VALUES ('synthetic','synthetic','','',?,'vscode',0,?,?,NULL)")
  .run(join(run, 'project'), Date.now(), rollout);

const root = `neo:${crypto.randomUUID()}`;
const ref = { adapter: 'codex-desktop', id: 'synthetic' };
const dbPath = join(run, 'data/daemon.db');
const app = await createDaemonApp({
    config: getConfig({ port: 0, host: '127.0.0.1', dbPath }),
    verbose: false,
  });
assert.notEqual(app.server.port, 8399);
const hub = new MessageHub({ defaultSessionId: 'global' });
const socket = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: createLocalSocket,
});
hub.registerTransport(socket);
const evidence: Record<string, unknown> = { daemonPort: app.server.port };
const refresh = async (queue = 'neo.work.driver.refresh') => {
  const job = app.jobQueue.enqueue({
    queue,
    payload: { scope: 'neo' },
    runAt: nowMs(),
  });
  const deadline = performance.now() + 25000;
  while (performance.now() < deadline) {
    const current = app.jobQueue.getJob(job.id)!;
    if (current.status === 'completed') return;
    assert.notEqual(current.status, 'dead', JSON.stringify(current));
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error('worker observation did not complete');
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
  db.prepare(`INSERT INTO neo_matters (id, session_id, title, request, status, created_at, updated_at)
    VALUES ('matter', ?, 'Work', 'Work', 'open', 1, 1)`).run(root);
  db.exec(`INSERT INTO neo_todos (id, matter_id, position, title, done_when, state, created_at, updated_at)
    VALUES ('task', 'matter', 0, 'Work', 'Done', 'doing', 1, 1)`);
  db.prepare(`INSERT INTO neo_todo_sessions (todo_id, target, ref, started_at) VALUES ('task', ?, ?, 1)`)
    .run(JSON.stringify({ verb: sweep ? 'adopt' : 'send', ref }), JSON.stringify(ref));
  await socket.connect();
  const turn = async (id: string, first: number, last: number) => {
    event('task_started', id);
    append('response_item', { type: 'message', role: 'user', id, content: [{ type: 'input_text', text: 'Work' }] });
    for (const [index, tokens] of [first, last].entries()) {
      if (index && last < first) append('compacted', {});
      append('token_usage_record', {
        turn_id: id, root_turn_id: id, response_id: id + index, model: 'synthetic',
        usage: { input_tokens: tokens, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 2 },
      });
    }
    event('task_complete', id);
    codex.prepare("UPDATE threads SET updated_at_ms = ? WHERE id = 'synthetic'").run(Date.now());
    db.prepare("UPDATE work_sessions SET last_activity_at = ? WHERE adapter = ? AND id = ?").run(Date.now(), ref.adapter, ref.id);
    await refresh(sweep && id === 'above' ? 'neo.pack.sweep' : undefined);
  };
  await turn('threshold', 140000, 150000);
  await turn('reduced', 310000, 60000);
  assert.deepEqual(actions, []);
  const refreshing = turn('above', 150000, 190000);
  const timer = setTimeout(() => compacting.reject(new Error('No compaction observed')), 10000);
  try {
    await compacting.promise;
  } finally {
    clearTimeout(timer);
  }
  if (sweep || afterTimeout) await refresh();
  const send = await hub.request<{ ok: boolean; reason?: string; notSent?: boolean }>('operation.invoke', {
    name: 'work.send', input: { ref, message: 'continue' },
  });
  assert.equal(send.ok, !missing, JSON.stringify(send));
  if (missing) {
    assert.equal(send.reason, 'not_delivered');
    assert.equal(send.notSent, true);
  }
  await refreshing;
  const recorded = new WorkTurnRepository(db).list(ref).map(t => t.usage?.context.last).filter(Boolean);
  assert.deepEqual(recorded, [150000, 60000, 190000]);
  assert.deepEqual(actions, missing ? ['compact', 'interrupt'] : ['compact', 'interrupt', 'continue']);
  Object.assign(evidence, { sweep, offset, actions, recorded, send });
  console.log(JSON.stringify(evidence));
} finally {
  await socket.close();
  hub.cleanup();
  codex.close();
  await app.cleanup();
  await stopPeer();
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
}
