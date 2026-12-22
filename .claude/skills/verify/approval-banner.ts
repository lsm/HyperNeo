import { fixtureEndpoint } from '../../../packages/daemon/tests/unit/1-core/desktop/fixture-endpoint.ts';
process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { sessionDoorPath } from '../../../packages/daemon/src/lib/messaging/session-door.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { createWebSocketHandlers } from '../../../packages/daemon/src/routes/setup-websocket.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'data/desktop'), { recursive: true });
mkdirSync(join(run, 'evidence'), { recursive: true });
const workspace = join(run, 'workspace');
mkdirSync(workspace);

const neo = `neo:${crypto.randomUUID()}`;
const worker = 'fixture-worker';
const askId = 'fixture-ask';
const chrome = 'com.google.Chrome';
const host = createServer((socket) => {
  let line = '';
  socket.on('data', (chunk) => {
    line += chunk;
    if (!line.includes('\n')) return;
    const read = JSON.parse(line);
    socket.end(JSON.stringify({ ok: true, result: {
      call_id: read.callId, bundle_id: chrome, class: 'observe', decision: 'allowed', reason: null, dispatched: true,
      content: [], structuredContent: { change_count: 12, type: 'text', byte_length: 31 },
    } }) + '\n');
  });
});

function send(input: unknown) {
  return new Promise<{ kind: string }>((done, reject) => {
    const call = request({ socketPath: sessionDoorPath(), path: '/', method: 'POST', agent: false, headers: { authorization: `Bearer ${readLocalCredential()}`, 'content-type': 'application/json', connection: 'close' } }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => {
        const result = JSON.parse(body);
        done(result.kind === 'completed' ? result.value : result);
      });
    });
    call.on('error', reject);
    call.end(JSON.stringify({ sender: worker, name: 'message.send', input }));
  });
}

const config = getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run });
const app = await createDaemonApp({ config, verbose: false });
async function rpc(name: string, input: unknown) {
  const call = Bun.spawn([process.execPath, join(import.meta.dir, 'rpc.ts'), name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: String(app.server.port) }, stdout: 'pipe', stderr: 'inherit',
  });
  const output = await new Response(call.stdout).text();
  assert.equal(await call.exited, 0);
  return JSON.parse(output).reply;
}
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  host.listen(fixtureEndpoint(join(run, 'data')));
  await once(host, 'listening');
  const db = app.db.getDatabase();
  for (const id of [neo, worker])
    db.prepare(`INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?, ?, ?, '2026-12-18T00:00:00Z', '2026-12-18T00:00:00Z', 'active', '{}', '{}')`).run(id, id, workspace);
  db.prepare('UPDATE sessions SET session_context = ? WHERE id = ?').run(JSON.stringify({ spaceId: 'fixture-space' }), worker);
  new NeoRepository(db).reserveBinding({ sessionId: neo, projectId: null, kind: 'neo' });
  const store = new NeoAskTodoRepository(db);
  store.openMatter({ id: askId, sessionId: neo, projectId: null, originMessageId: null, title: 'Fixture', request: 'Clear codes', createdAt: 1 });
  const grant = JSON.stringify([{ bundleId: chrome, name: chrome, seen: 'all' }]);
  db.prepare('UPDATE neo_matters SET desktop_apps = ? WHERE id = ?').run(grant, askId);
  const ask = (input: unknown) => invokeOperation(app.sessionManager.getOperationRegistry(), 'neo.question.ask', input, { source: 'mcp', sessionId: neo, role: 'neo' });
  const card = async (todoId: string, summary: string) => {
    store.addTodo(todoId, askId, { title: todoId, doneWhen: 'Cleared', instruction: null, check: null, named: null }, 1);
    new NeoTodoSessionRepository(db).bind(todoId, { adapter: 'hyperneo', id: worker }, 2);
    db.prepare("UPDATE neo_todos SET state = 'doing', approved_at = 2, desktop_apps = ? WHERE id = ?").run(grant, todoId);
    const action = { kind: 'clipboard', app: chrome, summary, call: { tool: 'clipboard_clear', args: { pid: 42, secret_copy: true } } };
    const reported = await send({ to: neo, kind: 'question', text: 'Codes copied.', question: { todoId, title: 'Clear?', options: ['Yes', 'No'], language: 'en', action } });
    assert.equal(reported.kind, 'accepted', JSON.stringify(reported));
    const relay = await ask({ kind: 'relay', todoId, text: 'Clear it?', options: ['Yes', 'No'] });
    assert(relay.kind === 'completed', JSON.stringify(relay));
    return (relay.value as { question: { id: string; action: { summary: string } } }).question;
  };
  const first = await card('first', 'Clear the first copy');
  console.log(`PASS seed: open action card ${first.id} before the page loads`);

  const dist = resolve('packages/web/dist');
  assert(existsSync(join(dist, 'neo/index.html')), 'Build web before the banner journey');
  let later: { id: string; action: { summary: string } }[] = [];
  const front = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req, server) {
    const path = new URL(req.url).pathname;
    if (path === '/fixture/next') {
      later = [await card('second', 'Clear the second copy'), await card('third', 'Clear the third copy')];
      return Response.json(later);
    }
    const refusal = await app.guardRequest(req);
    if (refusal) return refusal;
    if (path === '/ws') {
      const device = await app.authenticateUpgrade(req, '127.0.0.1');
      if (!device) return new Response('Unauthorized', { status: 401 });
      if (server.upgrade(req, { data: { connectionSessionId: 'global', device } })) return;
      return new Response('Upgrade failed', { status: 500 });
    }
    const asset = Bun.file(join(dist, path === '/neo' ? 'neo/index.html' : path));
    return await asset.exists() ? new Response(asset) : new Response('Not found', { status: 404 });
  }, websocket: createWebSocketHandlers(app.transport, app.sessionManager) });
  try {
    const pair = await rpc('device.pair.create', { kind: 'human', name: 'Synthetic banner browser' });
    const fixture = { url: `http://127.0.0.1:${front.port}/neo`, pairBase: `http://127.0.0.1:${app.server.port}`, pairCode: pair.code, askId, first: first.id };
    const browser = Bun.spawn(['node', join(import.meta.dir, 'approval-banner-web.mjs'), run], { stdin: new Blob([JSON.stringify(fixture)]), stdout: 'inherit', stderr: 'inherit' });
    assert.equal(await browser.exited, 0, 'Browser journey');
  } finally { front.stop(true); }
  assert.equal(later.length, 2, 'two later cards created');
} finally {
  if (host.listening) await new Promise<void>((done) => host.close(() => done()));
  await app.cleanup();
}
