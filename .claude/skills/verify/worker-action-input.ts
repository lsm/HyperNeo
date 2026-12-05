process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFileSync, chmodSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { sessionDoorPath } from '../../../packages/daemon/src/lib/messaging/session-door.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
mkdirSync(join(run, 'data/desktop'), { recursive: true });
mkdirSync(join(run, 'evidence'), { recursive: true });
const ghStub = join(run, 'bin/gh');
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), ghStub);
chmodSync(ghStub, 0o700);

const neo = 'fixture-neo';
const worker = 'fixture-worker';
const askId = 'fixture-ask';
const todoId = 'fixture-todo';
const spaceId = 'fixture-space';
const chrome = 'com.google.Chrome';
const helper = 'com.1password.1password';
const args = { pid: 42, window_id: 7, key: 'Return', ui_tree_revision: 5 };
const action = {
  kind: 'send',
  app: chrome,
  summary: 'Send the prepared message',
  call: { tool: 'press_key', args: { ...args, element_token: 's00000005:9' } },
};
const requests: { apps: string[]; tool: string; arguments: unknown }[] = [];
const receipts: unknown[] = [];
let hostRefusal: string | null = null;
let hostDisconnect = false;
const host = createServer((socket) => {
  let line = '';
  socket.on('data', (chunk) => {
    line += chunk;
    if (!line.includes('\n')) return;
    const read = JSON.parse(line);
    requests.push(read);
    if (hostDisconnect) {
      socket.end();
      return;
    }
    socket.end(JSON.stringify({ ok: true, result: {
      call_id: read.callId, bundle_id: chrome, class: 'observe',
      decision: hostRefusal ? 'refused' : 'allowed', reason: hostRefusal, dispatched: !hostRefusal,
      structuredContent: { window_id: 7, ui_tree_revision: 6 },
    } }) + '\n');
  });
});

function send(input: unknown) {
  return new Promise<{ kind: string; reason?: string }>((resolve, reject) => {
    const call = request({ socketPath: sessionDoorPath(), path: '/', method: 'POST', agent: false, headers: { authorization: `Bearer ${readLocalCredential()}`, 'content-type': 'application/json', connection: 'close' } }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => {
        try {
          const result = JSON.parse(body);
          receipts.push(result);
          resolve(result.kind === 'completed' ? result.value : result);
        } catch (error) { reject(error); }
      });
    });
    call.on('error', reject);
    call.end(JSON.stringify({ sender: worker, name: 'message.send', input }));
  });
}

const config = getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run });
const app = await createDaemonApp({ config, verbose: false });
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  host.listen(join(run, 'data/desktop/control.sock'));
  await once(host, 'listening');
  const db = app.db.getDatabase();
  for (const id of [neo, worker])
    db.prepare(`INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?, ?, ?, '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z', 'active', '{}', '{}')`).run(id, id, run);
  db.prepare('UPDATE sessions SET session_context = ? WHERE id = ?').run(JSON.stringify({ spaceId }), worker);
  new NeoRepository(db).reserveBinding({ sessionId: neo, projectId: null, kind: 'neo' });
  const store = new NeoAskTodoRepository(db);
  store.openAsk({ id: askId, sessionId: neo, projectId: null, originMessageId: null, title: 'Fixture', request: 'Send a message', createdAt: 1 });
  const todo = store.addTodo(todoId, askId, { title: 'Send', doneWhen: 'Sent', instruction: null, check: null, named: null }, 1);
  new NeoTodoSessionRepository(db).bind(todoId, { adapter: 'hyperneo', id: worker }, 2);
  const appGrant = (bundleId: string) => ({ bundleId, seen: 'all' });
  db.prepare('UPDATE neo_asks SET desktop_apps = ? WHERE id = ?').run(JSON.stringify([appGrant(chrome), appGrant(helper)]), askId);
  db.prepare("UPDATE neo_todos SET state = 'doing', approved_at = 2, desktop_apps = ? WHERE id = ?").run(JSON.stringify([appGrant(chrome)]), todo.id);
  const report = (approval: unknown) => send({ to: neo, kind: 'question', text: 'Message prepared.', question: {
    todoId, title: 'Send the message?', options: ['Yes', 'No'], language: 'en', action: approval,
  } });
  assert.deepEqual(await report({ ...action, app: helper }), { kind: 'rejected', reason: 'action_app_not_approved' });
  assert.deepEqual(await report({ ...action, call: { tool: 'press_key', args } }), { kind: 'rejected', reason: 'action_target_required' });
  assert.deepEqual(await report({ ...action, call: { tool: 'click', args: { pid: 42, window_id: 7, x: 0, y: 0 } } }), { kind: 'rejected', reason: 'target_unverified' });
  assert.equal((await report({ ...action, summary: 'Send\nnow' })).kind, 'failed');
  assert.equal((await report({ ...action, call: { ...action.call, approvedCard: 'forged' } })).kind, 'failed');
  assert.equal(requests.length, 0);
  db.prepare("UPDATE neo_todos SET desktop_apps = ? WHERE id = ?").run(JSON.stringify([appGrant(chrome), appGrant(helper)]), todo.id);
  hostRefusal = 'app_not_in_todo_scope';
  assert.deepEqual(await report(action), { kind: 'rejected', reason: hostRefusal });
  hostRefusal = null;
  hostDisconnect = true;
  assert.equal((await report(action)).kind, 'failed');
  hostDisconnect = false;
  const { key: _key, ...window } = args;
  assert.equal((await report({ ...action, call: { tool: 'click', args: { ...window, x: 0, y: 0 } } })).kind, 'accepted');
  const drag = await report({ ...action, call: { tool: 'drag', args: { ...window, from_x: 0, from_y: 0, to_x: 2, to_y: 2 } } });
  assert.equal(drag.kind, 'accepted', JSON.stringify(drag));
  const zoom = await report({ ...action, call: { tool: 'zoom', args: { pid: window.pid, window_id: window.window_id, x1: 0, y1: 0, x2: 2, y2: 2 } } });
  assert.equal(zoom.kind, 'accepted', JSON.stringify(zoom));
  assert.equal((await report(action)).kind, 'accepted');
  const relay = await invokeOperation(app.sessionManager.getOperationRegistry(), 'neo.question.ask', {
    kind: 'relay', todoId, text: 'Approve the action?', options: ['Yes', 'No'],
  }, { source: 'mcp', sessionId: neo, role: 'neo' });
  receipts.push(relay);
  assert.deepEqual(relay, { kind: 'completed', value: { ok: false, reason: 'action_card_unavailable: ask the human to perform the desktop action themselves.' } });
  assert.equal(requests.length, 6);
  for (const read of requests) {
    assert.deepEqual(read.apps, [chrome]);
    assert.equal(read.tool, 'get_window_state');
    const readArgs = read.arguments as Record<string, unknown>;
    assert.equal(readArgs.pid, args.pid);
    assert.equal(readArgs.window_id, args.window_id);
    assert(!('key' in readArgs));
    for (const key of ['x', 'y', 'from_x', 'from_y', 'to_x', 'to_y', 'x1', 'y1', 'x2', 'y2'])
      assert(!(key in readArgs));
  }
  assert.equal(store.listQuestions(askId).length, 0);
  const auditRpc = Bun.spawn([process.execPath, join(import.meta.dir, 'rpc.ts'), 'space.audit.list', JSON.stringify({ spaceId, sessionId: worker })], {
    env: { ...process.env, VERIFY_PORT: String(app.server.port) }, stdout: 'pipe', stderr: 'inherit',
  });
  const { reply: audit } = JSON.parse(await new Response(auditRpc.stdout).text());
  assert.equal(await auditRpc.exited, 0);
  receipts.push(audit);
  assert.equal(audit.ok, true, JSON.stringify(audit));
  const entries = audit.entries.filter((entry: { toolName: string }) => entry.toolName === 'desktop.call');
  assert.equal(entries.length, 6, 'Each host read attempt needs a desktop.call entry');
  const summaries = entries.map((entry: { sessionId: string; paramsSummary: string }) => {
    assert.equal(entry.sessionId, worker);
    const summary = JSON.parse(entry.paramsSummary);
    assert.deepEqual(Object.keys(summary).sort(), ['app', 'class', 'decision', 'dispatched', 'reason', 'session', 'todo', 'tool']);
    assert.equal(summary.todo, todoId);
    assert.equal(summary.session, worker);
    assert.equal(summary.tool, 'get_window_state');
    assert.equal(summary.app, chrome);
    assert.equal(summary.class, 'observe');
    return summary;
  });
  for (const [decision, reason, dispatched, count] of [
    ['allowed', null, true, 4],
    ['refused', 'app_not_in_todo_scope', false, 1],
    ['unknown', 'desktop_host_error', 'unknown', 1],
  ]) assert.equal(summaries.filter((summary: { decision: string; reason: string | null; dispatched: boolean | string }) =>
    summary.decision === decision && summary.reason === reason && summary.dispatched === dispatched
  ).length, count);
  console.log('PASS worker action input: scope and target refusals=3 schema refusals=2 host refusals=1 host disconnects=1 scoped window reads=6 audit entries=6 effect calls=0 cards=0');
} finally {
  if (host.listening) await new Promise<void>((resolve) => host.close(() => resolve()));
  await app.cleanup();
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify({ receipts, requests }, null, 2));
  writeFileSync(join(run, 'evidence/cleanup.json'), JSON.stringify({ stopped: true }));
}
