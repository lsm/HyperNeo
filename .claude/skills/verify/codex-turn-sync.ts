import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
process.env.HYPERNEO_SPACE ??= 'on';
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ServerWebSocket } from 'bun';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const [portText, runText] = process.argv.slice(2);
assert(runText);
const run = resolve(runText);
const port = Number(portText);
assert(Number.isInteger(port) && port > 0 && port < 65536 && port !== 8399);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
for (const dir of ['home/.codex/app-server-control', 'evidence', 'bin'])
  mkdirSync(join(run, dir), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
writeFileSync(join(run, 'bin/open'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
writeFileSync(
  join(run, 'bin/ps'),
  '#!/bin/sh\nprintf "%s\\n" /Applications/Codex.app/Contents/MacOS/Codex\n',
  { mode: 0o700 }
);
const model = {
  id: 'synthetic',
  model: 'gpt-6.1-sol',
  displayName: 'Synthetic',
  isDefault: true,
  supportedReasoningEfforts: [{ reasoningEffort: 'medium' }],
};
const thread = 'synthetic-shared-thread';
const turn = 'synthetic-turn';
const statePath = join(run, 'home/.codex/state_5.sqlite');
const state = new Database(statePath);
state.exec(
  `CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, updated_at_ms INTEGER); CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT)`
);
state.exec(
  `CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT, first_user_message TEXT, cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT, git_branch TEXT)`
);
state.close();
const rename = (name: string) => {
  const db = new Database(statePath);
  db.prepare(
    `INSERT INTO threads (id, name, cwd, source, archived, updated_at_ms) VALUES (?1, ?2, ?3, 'vscode', 0, ?4)
     ON CONFLICT(id) DO UPDATE SET name = ?2, updated_at_ms = ?4`
  ).run(thread, name, run, Date.now());
  db.close();
};
rename('Before turn');

const evidence: unknown[] = [];
const peers = new Set<ServerWebSocket<unknown>>();
const shared = Bun.serve({
  unix: join(run, 'home/.codex/app-server-control/app-server-control.sock'),
  fetch(request, server) {
    return server.upgrade(request) ? undefined : new Response('websocket only', { status: 400 });
  },
  websocket: {
    open: (socket) => void peers.add(socket),
    close: (socket) => void peers.delete(socket),
    message(socket, data) {
      const message = JSON.parse(String(data));
      if (!('id' in message)) return;
      evidence.push({ shared: message.method });
      const result =
        message.method === 'turn/start'
          ? { turn: { id: turn } }
          : message.method === 'model/list'
            ? { data: [model], nextCursor: null }
            : message.method === 'thread/start'
              ? { thread: { id: thread }, model: 'gpt-6.1-sol', reasoningEffort: 'medium' }
              : message.method === 'project/create'
                ? { project: { id: 'synthetic-project' } }
                : {};
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    },
  },
});
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const sessionId = 'neo:10000000-0000-4000-8000-000000000003';
const app = await createDaemonApp({
  config: getConfig({ port, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
try {
  await app.spaceRuntimeService.ready();
  const db = app.db.getDatabase();
  const row = () =>
    db
      .prepare(`SELECT name, change_seq FROM work_sessions WHERE adapter = 'codex-desktop' AND id = ?`)
      .get(thread) as { name: string; change_seq: number } | null;
  const waitFor = async (name: string, seconds: number) => {
    const deadline = Date.now() + seconds * 1000;
    while (Date.now() < deadline) {
      if (row()?.name === name) return true;
      await sleep(100);
    }
    return false;
  };
  db.exec(
    `INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES ('${sessionId}','Synthetic Neo','/tmp','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z','active','{}','{}')`
  );
  new NeoRepository(db).reserveBinding({ sessionId, kind: 'neo', projectId: null });
  new NeoAskTodoRepository(db).openMatter({
    id: 'synthetic-ask',
    projectId: null,
    sessionId,
    originMessageId: 'neo-track:synthetic-ask',
    title: 'Synthetic start',
    sourcePlan: null, goal: false,
    request: 'Start a Codex worker',
    createdAt: 1,
  });
  const handler = createOperationMcpHandler(
    () => app.sessionManager.getOperationRegistry(),
    () => ({ sessionId, role: 'neo' })
  );
  const reply = await handler({
    name: 'neo.todo.add',
    input: withTodoOperationWork('neo.todo.add', {
      plan: false,
      after: [],
      askId: 'synthetic-ask',
      title: 'App-server start',
      doneWhen: 'Facts retained',
      check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'missing-proof') } },
      instruction: 'Only a synthetic opening instruction',
      target: { verb: 'start', adapter: 'codex-desktop', model: 'gpt-6.1-sol', effort: 'medium' },
    }),
  });
  const started = JSON.parse((reply.content[0] as { text: string }).text);
  evidence.push({ started });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(peers.size, 1, 'the start keeps its app-server connection until the turn completes');
  assert(await waitFor('Before turn', 15), `row not written: ${JSON.stringify(row())}`);
  const before = row()!;
  console.log(`before turn: ${JSON.stringify(before)}`);

  await sleep(3_000);
  rename('After turn');
  await sleep(4_000);
  const quiet = row()!;
  evidence.push({ before, quiet });
  assert.equal(quiet.name, 'Before turn', 'nothing syncs without a trigger');
  console.log(`4 s after the state change, no notification: ${JSON.stringify(quiet)}`);

  const sent = Date.now();
  for (const peer of peers)
    peer.send(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId: thread, turn: { id: turn, status: 'completed' } },
      })
    );
  assert(await waitFor('After turn', 5), `row not synced: ${JSON.stringify(row())}`);
  const after = row()!;
  evidence.push({ after, ms: Date.now() - sent });
  assert(after.change_seq > before.change_seq);
  console.log(`after turn/completed: ${JSON.stringify(after)} in ${Date.now() - sent} ms`);
  console.log('PASS: Codex turn/completed synced codex-desktop without waiting for the 60 s sync');
} finally {
  await app.cleanup();
  shared.stop(true);
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
}
