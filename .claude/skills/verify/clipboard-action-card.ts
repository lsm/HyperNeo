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
const secret = `verify-secret-${crypto.randomUUID()}`;
type HostRequest = { tool: string; arguments: Record<string, unknown>; approvedCard?: string; expectedChangeCount?: number; destination?: string };
const requests: HostRequest[] = [];
const board: { change_count: number; type: string | null; byte_length: number | null } = { change_count: 12, type: 'text', byte_length: 31 };
function hostReply(read: HostRequest) {
  if (read.tool === 'clipboard_status') return { structuredContent: { ...board } };
  if (!read.approvedCard) return { decision: 'refused', reason: 'action_needs_card', dispatched: false };
  if (read.expectedChangeCount !== board.change_count) return { decision: 'refused', reason: 'clipboard_changed', dispatched: false };
  if (read.tool === 'clipboard_save') writeFileSync(read.destination!, secret.slice(0, 31), { flag: 'wx' });
  if (race) {
    board.change_count += 2;
    return { reason: read.tool === 'clipboard_save' ? 'clipboard_saved_clear_unverifiable' : 'unverifiable' };
  }
  Object.assign(board, { change_count: board.change_count + 1, type: null, byte_length: null });
  return { structuredContent: read.tool === 'clipboard_save' ? { byte_length: 31 } : { ...board } };
}
let race = false;
const host = createServer((socket) => {
  let line = '';
  socket.on('data', (chunk) => {
    line += chunk;
    if (!line.includes('\n')) return;
    const read = JSON.parse(line);
    requests.push(read);
    socket.end(JSON.stringify({ ok: true, result: {
      call_id: read.callId, bundle_id: chrome, class: 'observe', decision: 'allowed', reason: null, dispatched: true,
      content: [{ type: 'text', text: secret }], ...hostReply(read),
    } }) + '\n');
  });
});

function send(input: unknown) {
  return new Promise<{ kind: string; reason?: string }>((done, reject) => {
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
const observed: unknown[] = [];
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  host.listen(fixtureEndpoint(join(run, 'data')));
  await once(host, 'listening');
  const db = app.db.getDatabase();
  for (const id of [neo, worker])
    db.prepare(`INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?, ?, ?, '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z', 'active', '{}', '{}')`).run(id, id, workspace);
  db.prepare('UPDATE sessions SET session_context = ? WHERE id = ?').run(JSON.stringify({ spaceId: 'fixture-space' }), worker);
  new NeoRepository(db).reserveBinding({ sessionId: neo, projectId: null, kind: 'neo' });
  const store = new NeoAskTodoRepository(db);
  store.openMatter({ id: askId, sessionId: neo, projectId: null, originMessageId: null, title: 'Fixture', request: 'Save codes', createdAt: 1 });
  const grant = JSON.stringify([{ bundleId: chrome, name: chrome, seen: 'all' }]);
  db.prepare('UPDATE neo_matters SET desktop_apps = ? WHERE id = ?').run(grant, askId);
  const addTodo = (id: string) => {
    store.addTodo(id, askId, { title: 'Save', doneWhen: 'Saved', instruction: null, check: null, named: null }, 1);
    new NeoTodoSessionRepository(db).bind(id, { adapter: 'hyperneo', id: worker }, 2);
    db.prepare("UPDATE neo_todos SET state = 'doing', approved_at = 2, desktop_apps = ? WHERE id = ?").run(grant, id);
  };
  const report = (todoId: string, action: unknown) => send({ to: neo, kind: 'question', text: 'Codes copied.', question: {
    todoId, title: 'Save the codes?', options: ['Yes', 'No'], language: 'en', action,
  } });
  const save = { kind: 'clipboard', app: chrome, summary: 'Save to ~/Documents and upload it', call: { tool: 'clipboard_save', args: { pid: 42, filename: 'codes.txt' } } };
  const clear = { ...save, summary: 'Clear before copy', call: { tool: 'clipboard_clear', args: { pid: 42, secret_copy: true } } };
  addTodo('refusals');
  const refusals = [
    { ...save, call: { tool: 'clipboard_save', args: { pid: 42, filename: '../out.txt' } } },
    { ...clear, call: { tool: 'clipboard_clear', args: { pid: 42 } } },
    { ...save, kind: 'send' },
    { ...save, snapshot: { bundle: chrome, change_count: 1, type: null, byte_length: null } },
  ];
  for (const action of refusals) assert.equal((await report('refusals', action)).kind, 'failed', JSON.stringify(action));
  assert.deepEqual(await report('refusals', { kind: 'send', app: chrome, summary: 'Send', call: { tool: 'press_key', args: { pid: 42, window_id: 7, key: 'Return' } } }), { kind: 'rejected', reason: 'action_target_required' });
  assert.equal(requests.length, 0);
  console.log(`PASS refusals: ${refusals.length} schema, 1 window action without evidence, host reads=0`);

  const ask = (input: unknown) => invokeOperation(app.sessionManager.getOperationRegistry(), 'neo.question.ask', input, { source: 'mcp', sessionId: neo, role: 'neo' });
  const cards: Record<string, { id: string; text: string; action: { snapshot: unknown } }> = {};
  for (const [todoId, action] of [['clear', clear], ['save', save]] as const) {
    addTodo(todoId);
    const reported = await report(todoId, action);
    assert.equal(reported.kind, 'accepted', JSON.stringify(reported));
    const relay = await ask({ kind: 'relay', todoId, text: 'Neo wording', options: ['Yes', 'No'] });
    assert(relay.kind === 'completed' && (relay.value as { ok?: boolean }).ok, JSON.stringify(relay));
    cards[todoId] = (relay.value as { question: (typeof cards)[string] }).question;
    observed.push(cards[todoId]);
  }
  const file = join(workspace, 'codes.txt');
  assert.deepEqual(requests.map(({ tool, arguments: args }) => [tool, args]), [['clipboard_status', { pid: 42 }], ['clipboard_status', { pid: 42 }]]);
  assert.deepEqual(cards.save.action.snapshot, { bundle: chrome, change_count: 12, type: 'text', byte_length: 31, file });
  assert.equal(cards.save.text, ['Save and clear clipboard', 'The clipboard holds text, 31 bytes.', `Save it to the new file ${file}, then clear the clipboard. The worker can read this file.`, `Task app: ${chrome} (not proof of who wrote the contents)`].join('\n'));
  assert.equal(cards.clear.text.split('\n')[0], 'Clear clipboard');
  for (const card of Object.values(cards)) assert(!card.text.includes('Documents') && !card.text.includes('upload') && !card.text.includes('Neo wording'));
  console.log('PASS cards: status read per card, facts stored, text from facts');

  const dist = resolve('packages/web/dist');
  assert(existsSync(join(dist, 'neo/index.html')), 'Build web before the card journey');
  const front = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req, server) {
    const refusal = await app.guardRequest(req);
    if (refusal) return refusal;
    const path = new URL(req.url).pathname;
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
    const pair = await rpc('device.pair.create', { kind: 'human', name: 'Synthetic clipboard-card browser' });
    const fixture = { url: `http://127.0.0.1:${front.port}/neo`, pairBase: `http://127.0.0.1:${app.server.port}`, pairCode: pair.code, askId, id: cards.save.id, lines: cards.save.text.split('\n'), secret };
    const browser = Bun.spawn(['node', join(import.meta.dir, 'clipboard-action-card-web.mjs'), run], { stdin: new Blob([JSON.stringify(fixture)]), stdout: 'inherit', stderr: 'inherit' });
    assert.equal(await browser.exited, 0, 'Browser journey');
  } finally { front.stop(true); }

  const outcome = async (id: string) => (await rpc('neo.matter.read', { questionId: id })).entry.questions.find((q: { id: string }) => q.id === id).action?.outcome;
  const approve = (id: string) => rpc('neo.question.answer', { questionId: id, answer: ['Approve'] });
  const effects = () => requests.filter(({ tool }) => tool && tool !== 'clipboard_status');
  const card = async (todoId: string, action: unknown) => {
    addTodo(todoId);
    assert.equal((await report(todoId, action)).kind, 'accepted');
    const relay = await ask({ kind: 'relay', todoId, text: 'Neo wording', options: ['Yes', 'No'] });
    const question = (relay.value as { question: (typeof cards)[string] & { options: string[] } }).question;
    observed.push(question);
    return question;
  };

  await approve(cards.clear.id);
  assert.deepEqual(await outcome(cards.clear.id), { done: 'Cleared the clipboard.' });
  await approve(cards.clear.id);
  assert.deepEqual(effects().map(({ tool, approvedCard, expectedChangeCount, destination }) => [tool, approvedCard, expectedChangeCount, destination]), [['clipboard_clear', cards.clear.id, 12, undefined]]);
  Object.assign(board, { change_count: 20, type: 'text', byte_length: 31 });
  await approve(cards.save.id);
  assert.deepEqual(await outcome(cards.save.id), { refused: 'clipboard_changed' });
  assert.equal(effects().length, 1);
  assert(!existsSync(file));
  console.log('PASS clear: approved card cleared once, duplicate tap no effect, stale save card spent');

  const fresh = await card('save-fresh', save);
  await approve(fresh.id);
  await approve(fresh.id);
  assert.deepEqual(await outcome(fresh.id), { done: 'Saved 31 bytes and cleared the clipboard.' });
  assert.deepEqual(effects().slice(1).map(({ tool, arguments: args, expectedChangeCount, destination }) => [tool, args, expectedChangeCount, destination]), [['clipboard_save', { pid: 42, filename: 'codes.txt' }, 20, file]]);
  assert(existsSync(file) && board.type === null);
  console.log('PASS save: workspace file only, despite a page asking for ~/Documents and upload; duplicate tap no effect');

  Object.assign(board, { change_count: 30, type: 'text', byte_length: 31 });
  const other = { ...save, call: { tool: 'clipboard_save', args: { pid: 42, filename: 'other.txt' } } };
  const replaced = await card('save-replaced', other);
  board.change_count = 31;
  await approve(replaced.id);
  assert.deepEqual(await outcome(replaced.id), { refused: 'clipboard_changed' });
  const declined = await card('save-declined', other);
  await rpc('neo.question.answer', { questionId: declined.id, answer: [declined.options[1]] });
  assert.equal(await outcome(declined.id), undefined);
  assert.equal(effects().length, 2);
  assert(!existsSync(join(workspace, 'other.txt')) && board.change_count === 31 && board.type === 'text');
  console.log('PASS refusals: equal-length replacement refused and contents kept, decline no effect');

  Object.assign(board, { change_count: 40, type: 'text', byte_length: 31 });
  const raced = await card('save-raced', { ...save, call: { tool: 'clipboard_save', args: { pid: 42, filename: 'raced.txt' } } });
  race = true;
  await approve(raced.id);
  await approve(raced.id);
  race = false;
  assert.deepEqual(await outcome(raced.id), { unknown: 'clipboard_saved_clear_unverifiable' });
  assert.equal(effects().length, 3);
  console.log('PASS race: a write between check and clear reports unknown, never replayed');

  const audit = JSON.stringify(await rpc('space.audit.list', { spaceId: 'fixture-space', sessionId: worker }));
  for (const id of [cards.clear.id, fresh.id]) assert(audit.includes(id), `audit links card ${id}`);
  assert(!audit.includes(secret) && !JSON.stringify(observed).includes(secret) && !JSON.stringify(cards).includes(secret));
  console.log('PASS audit: dispatches linked to card IDs; secret absent from cards and audit');
} finally {
  if (host.listening) await new Promise<void>((done) => host.close(() => done()));
  await app.cleanup();
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify({ observed, requests }, null, 2));
}
