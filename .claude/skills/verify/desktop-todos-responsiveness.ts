import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const [run] = process.argv.slice(2);
const data = join(run, 'data');
const dbPath = join(data, 'daemon.db');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
assert(!existsSync(dbPath));
mkdirSync(join(run, 'evidence'));
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath }),
  verbose: false,
});
let socket: WebSocket | undefined;
let mainReads = 0;
let maxLagMs = 0;
const replies: { worker: string; todo: string | null; state: string }[][] = [];
try {
  assert.notEqual(app.server.port, 8399);
  await app.spaceRuntimeService.ready();
  const db = app.db.getDatabase();
  const apps = JSON.stringify([{ bundleId: 'com.example.editor', seen: 'all' }]);
  db.prepare("INSERT INTO neo_matters (id, session_id, title, request, status, desktop_apps, created_at, updated_at) VALUES ('proof', 'neo:proof', 'Synthetic matter', '', 'open', ?, 1, 1)").run(apps);
  const todo = db.prepare("INSERT INTO neo_todos (id, matter_id, position, title, done_when, state, desktop_apps, approved_at, created_at, updated_at) VALUES (?, 'proof', ?, ?, '', ?, ?, 1, 1, 1)");
  const link = db.prepare("INSERT INTO neo_todo_sessions (todo_id, target, ref) VALUES (?, '{}', ?)");
  const fixtures = [
    { id: 'local', title: 'Approved local task', state: 'doing' },
    { id: 'finished', title: 'Finished task', state: 'done' },
    { id: 'remote', title: 'Remote task', state: 'doing', daemon: 'peer' },
  ];
  for (const [position, { id, title, state, daemon }] of fixtures.entries()) {
    todo.run(id, position, title, state, apps);
    link.run(id, JSON.stringify({ id, adapter: 'hyperneo', daemon }));
  }
  const ws = new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`, {
    headers: { authorization: `Bearer ${await readLocalCredential()}` },
  } as never);
  socket = ws;
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error('RPC connection failed'));
  });
  const waitCell = new Int32Array(new SharedArrayBuffer(4));
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    if (sql.includes("json_extract(s.ref, '$.id') AS worker")) {
      mainReads++;
      if (mainReads === 1) Atomics.wait(waitCell, 0, 0, 1200);
    }
    return prepare(sql);
  }) as typeof db.prepare;
  let tick = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    maxLagMs = Math.max(maxLagMs, now - tick - 10);
    tick = now;
  }, 10);
  try {
    for (const input of [{}, { worker: 'finished' }, { worker: 'remote' }]) {
      const id = crypto.randomUUID();
      const workers = await new Promise<(typeof replies)[number]>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('desktop.status timed out')), 10000);
        ws.onmessage = (event) => {
          const reply = JSON.parse(String(event.data));
          if (reply.id !== id && reply.requestId !== id) return;
          clearTimeout(timeout);
          if (reply.error || !reply.data?.workers) reject(new Error(JSON.stringify(reply)));
          else resolve(reply.data.workers);
        };
        ws.send(JSON.stringify({
          id, type: 'REQ', sessionId: 'global', method: 'operation.invoke',
          data: { name: 'desktop.status', input }, timestamp: new Date().toISOString(), version: '1.0.0',
        }));
      });
      replies.push(workers);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    clearInterval(timer);
    db.prepare = prepare;
  }
  assert.deepEqual(replies, [
    [{ worker: 'local', todo: 'Approved local task', state: 'unavailable' }],
    [{ worker: 'finished', todo: 'Finished task', state: 'off' }],
    [{ worker: 'remote', todo: null, state: 'off' }],
  ]);
  assert.equal(mainReads, 0, 'desktop status must keep todo SQL off the event loop');
  assert(maxLagMs < 1000, 'daemon event loop must remain responsive');
} finally {
  socket?.close();
  await app.cleanup();
  const evidence = { mainReads, maxLagMs, replies };
  writeFileSync(join(run, 'evidence/desktop-todos.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
}
