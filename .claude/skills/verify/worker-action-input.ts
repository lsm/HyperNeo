import { fixtureEndpoint } from '../../../packages/daemon/tests/unit/1-core/desktop/fixture-endpoint.ts';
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
import { createWebSocketHandlers } from '../../../packages/daemon/src/routes/setup-websocket.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { saveNeoPackPreference } from '../../../packages/daemon/src/lib/neo/preferences.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';

const run = resolve(process.argv.at(-1)!);
const proveCard = process.argv.includes('--card');
const proveDispatch = process.argv.includes('--dispatch');
const proveStaleClick = process.argv.includes('--stale-click');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
mkdirSync(join(run, 'data/desktop'), { recursive: true });
mkdirSync(join(run, 'evidence'), { recursive: true });
const ghStub = join(run, 'bin/gh');
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), ghStub);
chmodSync(ghStub, 0o700);

const neo = `neo:${crypto.randomUUID()}`;
const worker = 'fixture-worker';
const askId = 'fixture-ask';
const todoId = 'fixture-todo';
const spaceId = 'fixture-space';
const proveRevision = process.argv.includes('--revision');
const chrome = 'com.google.Chrome';
const safari = 'com.apple.Safari';
const helper = 'com.1password.1password';
const args = { pid: 42, window_id: 7, key: 'Return', ui_tree_revision: 5 };
const action = {
  kind: 'send',
  app: chrome,
  summary: 'Send the prepared message',
  call: { tool: 'press_key', args: { ...args, element_token: 's00000005:9' } },
};
const freshToken = 's00000006:3';
let revision = 6;
let currentToken = freshToken;
const recipient = 'To: Example Recipient';
const draft = 'Prepared message';
const windowTitle = 'Example conversation';
const windowIdentity = { pid: args.pid, window_id: args.window_id };
const row = { role: 'AXTextField', label: 'Message', value: draft };
const snapshot = {
  window: windowTitle,
  view: { origin: 'https://mail.example', path: '/inbox', fields: [''], values: [draft], section: [], alone: true },
  target: { role: row.role, label: row.label, at: [0, 0, 60, 20], scroll_path: [] },
  rows: [{ role: 'AXStaticText', label: recipient }, row],
};
const requests: { callId: string; apps: string[]; tool: string; arguments: unknown; approvedCard?: string; dispatchByMs?: number }[] = [];
const receipts: unknown[] = [];
let hostRefusal: string | null = null;
let hostDisconnect = false;
let currentRecipient = recipient;
let currentTarget = row.label;
let currentDraft = draft;
let paymentFacts: Record<string, unknown> | undefined;
let currentPath = '/inbox';
let currentBundle = chrome;
let duplicateTarget = false;
let truncated = false;
let olderDriver = false;
let windowReplyDelay = 0;
let beforeReadReply: (() => void) | undefined;
let beforeEffectReply: (() => { reason: string; dispatched: boolean } | void) | undefined;
let legacy = false;
let driverVersion: string | undefined;
function snapshotReply(locate: boolean) {
  if (liveRows) return vehiclesReply(liveRows, locate);
  if (legacy) return {
    ...windowIdentity, window_bounds: { x: 0, y: 0 }, screenshot_scale: 1,
    snapshot_id: 's00000005', tree_markdown: '- [1] AXButton "SAVE"',
  };
  if (currentBundle === safari) return {
    ...windowIdentity, window_title: 'Fixture', window_bounds: { x: 0, y: 0 }, screenshot_scale: 1,
    snapshot_id: 's00000006', ui_tree_revision: 1797349504770123, observations: [],
    elements: [{ role: 'AXButton', label: 'SAVE', walk_order: 1, element_token: freshToken, frame: { x: 0, y: 0, w: 60, h: 20 } }],
  };
  const order = (index: number) => olderDriver ? {} : { walk_order: index };
  const targetRow = { ...row, label: currentTarget, value: currentDraft, ...order(locate ? 2 : 3), element_token: currentToken, frame: { x: 100, y: 200, w: 60, h: 20 }, web_origin: 'https://mail.example', web_path: currentPath };
  return {
    ...windowIdentity,
    window_title: windowTitle,
    window_bounds: { x: 100, y: 200, width: 300, height: 100 },
    screenshot_scale: 2,
    ui_tree_revision: revision,
    located: locate ? 2 : undefined,
    truncated,
    truncation_reason: truncated ? 'node_budget' : undefined,
    elements: [targetRow, ...(duplicateTarget ? [{ ...targetRow, walk_order: 4, element_token: 's00000006:4', frame: { ...targetRow.frame, y: 240 } }] : [])],
    observations: [
      { role: 'AXStaticText', walk_order: 0, label: currentRecipient },
      { role: 'AXStaticText', walk_order: 1, label: 'Earlier transcript message', scroll_path: [1] },
      ...(!locate ? [{ role: 'AXStaticText', walk_order: 2, label: 'New transcript message', scroll_path: [1] }] : []),
    ],
  };
}
const plates = ['ABC 1001', 'ABC 1002', 'ABC 1003'];
let liveRows: string[] | undefined;
let liveSecond = 0;
function vehiclesReply(shown: string[], locate: boolean) {
  liveSecond++;
  const rows: Record<string, unknown>[] = [];
  const add = (role: string, depth: number, more: object = {}) => rows.push({ role, depth, walk_order: rows.length, ...more });
  const remove = (index: number) => add('AXButton', 4, {
    label: 'DELETE', element_token: `s${String(liveSecond).padStart(8, '0')}:${rows.length}`,
    frame: { x: 900, y: 300 + index * 50, w: 64, h: 35 }, web_origin: 'https://garage.example', web_path: '/vehicles',
  });
  add('AXStaticText', 1, { value: `Session ends in ${600 - liveSecond}` });
  add('AXTable', 1);
  shown.forEach((plate, index) => { add('AXRow', 2); add('AXStaticText', 4, { value: plate }); remove(index); });
  add('AXColumn', 2);
  shown.forEach((_plate, index) => { add('AXCell', 3); remove(index); });
  return {
    ...windowIdentity, window_title: 'Vehicles', window_bounds: { x: 0, y: 0 }, screenshot_scale: 1,
    ui_tree_revision: liveSecond, located: locate ? 7 : undefined,
    elements: rows.filter(row => row.element_token), observations: rows.filter(row => !row.element_token),
  };
}
let dialogHost: ((read: (typeof requests)[number], socket: import('node:net').Socket) => void) | undefined;
const host = createServer((socket) => {
  let line = '';
  socket.on('data', (chunk) => {
    line += chunk;
    if (!line.includes('\n')) return;
    const read = JSON.parse(line);
    if (read.action === 'closeEnded') {
      socket.end(JSON.stringify({ ok: true }) + '\n');
      return;
    }
    if (read.action === 'build') {
      socket.end(JSON.stringify({ ok: true, result: { version: '0.68.0', commit: 'a'.repeat(40), driverVersion, ...(paymentFacts && { features: ['paymentRead','paymentFacts','commitmentGate'] }) } }) + '\n');
      return;
    }
    requests.push(read);
    if (dialogHost) return dialogHost(read, socket);
    if (hostDisconnect) {
      socket.end();
      return;
    }
    if (read.tool === 'get_window_state') beforeReadReply?.();
    const refusal = read.approvedCard ? beforeEffectReply?.() : undefined;
    const reason = refusal?.reason ?? hostRefusal;
    const reply = JSON.stringify({ ok: true, result: {
      call_id: read.callId, bundle_id: currentBundle, class: 'observe',
      ...(reason === 'desktop_queued' && { occupied: 1 }),
      decision: reason ? 'refused' : 'allowed', reason, dispatched: refusal?.dispatched ?? !reason,
      structuredContent: read.tool === 'get_window_state'
        ? { ...snapshotReply(read.arguments.locate !== undefined), payment_facts: paymentFacts }
        : { effect: 'confirmed' },
    } }) + '\n';
    if (read.tool === 'get_window_state' && windowReplyDelay)
      setTimeout(() => { if (!socket.destroyed) socket.end(reply); }, windowReplyDelay).unref();
    else socket.end(reply);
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
async function rpc(name: string, input: unknown) {
  const call = Bun.spawn([process.execPath, join(import.meta.dir, 'rpc.ts'), name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: String(app.server.port) }, stdout: 'pipe', stderr: 'inherit',
  });
  const output = await new Response(call.stdout).text();
  assert.equal(await call.exited, 0);
  return JSON.parse(output).reply;
}

async function proveBrowser(script: string, fields: object) {
  const dist = resolve(process.argv.find(arg => arg.startsWith('--dist='))?.slice(7) ?? 'packages/web/dist');
  assert(existsSync(join(dist, 'neo/index.html')), 'Build web before the card journey');
  const front = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request, server) {
    const refusal = await app.guardRequest(request);
    if (refusal) return refusal;
    const path = new URL(request.url).pathname;
    if (path === '/ws') {
      const device = await app.authenticateUpgrade(request, '127.0.0.1');
      if (!device) return new Response('Unauthorized', { status: 401 });
      if (server.upgrade(request, { data: { connectionSessionId: 'global', device } })) return;
      return new Response('Upgrade failed', { status: 500 });
    }
    const file = Bun.file(join(dist, path === '/neo' ? 'neo/index.html' : path));
    return await file.exists() ? new Response(file) : new Response('Not found', { status: 404 });
  }, websocket: createWebSocketHandlers(app.transport, app.sessionManager) });
  try {
    const pair = await rpc('device.pair.create', { kind: 'human', name: 'Synthetic action-card browser' });
    assert(pair.ok);
    const fixture = { url: `http://127.0.0.1:${front.port}/neo`, pairBase: `http://127.0.0.1:${app.server.port}`, pairCode: pair.code, askId, ...fields };
    const browser = Bun.spawn(['node', join(import.meta.dir, script), run], {
      stdin: new Blob([JSON.stringify(fixture)]), stdout: 'inherit', stderr: 'inherit',
    });
    assert.equal(await browser.exited, 0, 'Browser journey');
  } finally { front.stop(true); }
}

try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  host.listen(fixtureEndpoint(join(run, 'data')));
  await once(host, 'listening');
  const db = app.db.getDatabase();
  for (const id of [neo, worker])
    db.prepare(`INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?, ?, ?, '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z', 'active', '{}', '{}')`).run(id, id, run);
  db.prepare('UPDATE sessions SET session_context = ? WHERE id = ?').run(JSON.stringify({ spaceId }), worker);
  new NeoRepository(db).reserveBinding({ sessionId: neo, projectId: null, kind: 'neo' });
  const store = new NeoAskTodoRepository(db);
  store.openMatter({ id: askId, sessionId: neo, projectId: null, originMessageId: null, title: 'Fixture', request: 'Send a message', createdAt: 1 });
  const appGrant = (bundleId: string) => ({ bundleId, name: bundleId, seen: 'all' });
  const addFixtureTodo = (id: string) => {
    const todo = store.addTodo(id, askId, { title: 'Send', doneWhen: 'Sent', instruction: null, check: null, named: null }, 1);
    new NeoTodoSessionRepository(db).bind(id, { adapter: 'hyperneo', id: worker }, 2);
    db.prepare("UPDATE neo_todos SET state = 'doing', approved_at = 2, desktop_apps = ? WHERE id = ?").run(JSON.stringify([appGrant(chrome)]), id);
    return todo;
  };
  const todo = addFixtureTodo(todoId);
  db.prepare('UPDATE neo_matters SET desktop_apps = ? WHERE id = ?').run(JSON.stringify([appGrant(chrome), appGrant(helper)]), askId);
  const report = (approval: unknown, language = 'en', id = todoId) => send({ to: neo, kind: 'question', text: 'Message prepared.', question: {
    todoId: id, title: 'Send the message?', options: ['Yes', 'No'], language, action: approval,
  } });
  assert.deepEqual(await report({ ...action, app: helper }), { kind: 'rejected', reason: 'action_app_not_approved' });
  assert.deepEqual(await report({ ...action, call: { tool: 'press_key', args } }), { kind: 'rejected', reason: 'action_target_required' });
  assert.deepEqual(await report({ ...action, call: { tool: 'click', args: { pid: 42, window_id: 7, x: 0, y: 0 } } }), { kind: 'rejected', reason: 'action_ui_tree_revision_required' });
  const tokenTarget = { ...windowIdentity, element_token: action.call.args.element_token };
  const tokenCalls = [
    { tool: 'press_key', args: { ...tokenTarget, key: 'Return' } },
    { tool: 'click', args: tokenTarget },
  ];
  for (const call of tokenCalls)
    assert.deepEqual(await report({ ...action, call }), { kind: 'rejected', reason: 'action_ui_tree_revision_required' });
  assert.equal((await report({ ...action, summary: 'Send\nnow' })).kind, 'failed');
  assert.equal((await report({ ...action, snapshot })).kind, 'failed');
  assert.equal((await report({ ...action, call: { ...action.call, approvedCard: 'forged' } })).kind, 'failed');
  assert.equal((await report({ ...action, call: { ...action.call, args: { ...action.call.args, repeatable: true } } })).kind, 'failed');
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
  for (const call of tokenCalls)
    assert.equal((await report({ ...action, call: { ...call, args: { ...call.args, ui_tree_revision: args.ui_tree_revision } } })).kind, 'accepted');
  assert.equal(requests.length, 7);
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
  const audit = await rpc('space.audit.list', { spaceId, sessionId: worker });
  receipts.push(audit);
  assert.equal(audit.ok, true, JSON.stringify(audit));
  const entries = audit.entries.filter((entry: { toolName: string }) => entry.toolName === 'desktop.call');
  assert.equal(entries.length, 7, 'Each host read attempt needs a desktop.call entry');
  const summaries = entries.map((entry: { sessionId: string; paramsSummary: string }) => {
    assert.equal(entry.sessionId, worker);
    const summary = JSON.parse(entry.paramsSummary);
    const keys = ['app', 'callId', 'class', 'decision', 'dispatched', 'reason', 'session', 'todo', 'tool'];
    if (summary.decision === 'unknown') {
      keys.push('error');
      assert.equal(summary.error, 'Desktop host closed without a reply.');
    }
    assert.deepEqual(Object.keys(summary).sort(), keys.sort());
    assert.equal(summary.todo, todoId);
    assert.equal(summary.session, worker);
    assert.equal(summary.tool, 'get_window_state');
    assert.equal(summary.app, chrome);
    assert.equal(summary.class, 'observe');
    return summary;
  });
  assert.deepEqual(summaries.map((summary: { callId: string }) => summary.callId).sort(), requests.map((request) => request.callId).sort());
  for (const [decision, reason, dispatched, count] of [
    ['allowed', null, true, 5],
    ['refused', 'app_not_in_todo_scope', false, 1],
    ['unknown', 'desktop_host_error', 'unknown', 1],
  ]) assert.equal(summaries.filter((summary: { decision: string; reason: string | null; dispatched: boolean | string }) =>
    summary.decision === decision && summary.reason === reason && summary.dispatched === dispatched
  ).length, count);
  console.log('PASS worker action input: scope and target refusals=5 schema refusals=4 host refusals=1 host disconnects=1 scoped window reads=7 audit entries=7 effect calls=0 cards=0');
  if (process.argv.includes('--payment-wait')) {
    await app.db.updateGlobalSettings({ language: 'en' });
    saveNeoPackPreference(db, 'delegation', { kind: 'global', key: '' }, 'payment', 'confirmed', 1);
    const open = async (id: string, kind = 'payment') => {
      addFixtureTodo(id);
      const summary = kind === 'payment' ? 'Pay Example Store USD 14 for a book' : 'Delete the draft';
      const click = { ...action, kind, summary,
        ...(kind === 'payment' && { payment: { amount: '14', currency: 'USD', method: 'Card', payee: 'Example Store' } }),
        call: { tool: 'click', args: {
        ...windowIdentity, element_token: action.call.args.element_token, ui_tree_revision: args.ui_tree_revision,
      } } };
      const reported = await report(click, 'en', id);
      assert.equal(reported.kind, 'accepted', JSON.stringify(reported));
      const relay = await invokeOperation(app.sessionManager.getOperationRegistry(), 'neo.question.ask',
        { kind: 'relay', todoId: id, text: summary, options: [] },
        { source: 'mcp', sessionId: neo, role: 'neo' });
      assert(relay.kind === 'completed');
      return (relay.value as { question: { id: string } }).question.id;
    };
    const approved = {address:'https://mail.example/inbox',button:['AXButton','pay'],amount:['14','usd'],numbers:[],payee:['example store'],method:[],choices:[]};
    paymentFacts = approved;
    const payment = await open('pay');
    const decline = await open('decline');
    const control = await open('control', 'delete');
    currentPath = '/other';
    db.prepare('UPDATE neo_questions SET created_at = ? WHERE id IN (?, ?)').run(Date.now() - 86400000, payment, control);
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 15000;
      const timer = setInterval(() => {
        if (store.getQuestion(control)?.state === 'open' && Date.now() < deadline) return;
        clearInterval(timer);
        if (store.getQuestion(control)?.state === 'retired') resolve();
        else reject(new Error('No expiry sweep'));
      }, 100);
    });
    assert.match(store.getQuestion(control)?.retiredReason ?? '', /expired after 10 minutes/);
    for (const questionId of [payment, decline])
      assert.equal((await rpc('neo.question.get', { questionId })).question.state, 'open');
    const handlers = (app.jobProcessor as unknown as {
      handlers: Map<string, { handler: (job: ReturnType<typeof app.jobQueue.dequeue>[number]) => Promise<unknown> }>;
    }).handlers;
    for (const [questionId, answer] of [[payment, 'Approve'], [decline, "Don't approve"]]) {
      await rpc('neo.question.answer', { questionId, answer: [answer] });
      const [followup] = app.jobQueue.dequeue('neo.question.followup', 1);
      assert(followup);
      await handlers.get('neo.question.followup')!.handler(followup);
      const result = await rpc('neo.question.get', { questionId });
      assert.deepEqual(result.question.answer, [answer]);
      assert(result.answerDelivery[0].receipt);
    }
    const delivery = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
    try {
      await delivery.deliverQuestionAnswers(payment);
    } finally { await delivery.dispose(); }
    assert.equal(requests.filter(r => r.approvedCard).length, 0);
    const jobs = app.jobQueue.dequeue('worker_input', 3);
    assert.equal(jobs.length, 2);
    db.prepare("UPDATE sessions SET session_context = NULL WHERE id = ?").run(worker);
    for (const job of jobs) await handlers.get('worker_input')!.handler(job);
    const mail = app.db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': worker });
    assert.equal(mail.length, 2);
    assert.match(JSON.stringify(mail), /amount, currency and payee/);
    assert.match(JSON.stringify(mail), /declined/);
    db.prepare("UPDATE neo_todos SET state = 'done' WHERE id <> 'pay'").run();
    const press = async () => {
      const reply = await invokeOperation(app.sessionManager.getOperationRegistry(), 'desktop.call',
        {tool:'click',effect:'payment',args:{...windowIdentity,element_token:currentToken,ui_tree_revision:revision}},
        {source:'mcp',sessionId:worker,role:'direct_task_worker'});
      assert(reply.kind === 'completed', JSON.stringify(reply));
      return reply.value as {dispatched:boolean;reason:string|null};
    };
    for (const change of [{amount:['15','usd']},{amount:['14','cad']},{payee:['other']}]) {
      paymentFacts = {...approved,...change};
      const result = await press();
      assert.equal(result.reason,'action_needs_card',JSON.stringify(result));
      assert.equal(result.dispatched,false);
    }
    assert.equal(requests.filter(r=>r.approvedCard).length,0);
    paymentFacts = {...approved,address:'https://mail.example/other'};
    const result = await press();
    assert.equal(result.dispatched,true,JSON.stringify(result));
    assert.deepEqual(requests.filter(r=>r.approvedCard).map(r=>r.approvedCard),[payment]);
    console.log('PASS payment changes refused=3 matching worker clicks=1');
    console.log('PASS expired delete=1 open payments=2 approved=1 declined=1 worker inputs=2 saved clicks=0');
  }
  if (proveCard || proveDispatch) {
    const { key: _key, ...target } = action.call.args;
    const exactText = '  **actual** <strong>literal</strong>  ';
    const proposed = {
      ...action,
      summary: 'Type the word draft',
      call: { tool: 'type_text', args: { ...target, text: exactText } },
    };
    assert.equal((await report(proposed)).kind, 'accepted');
    const ask = (input: unknown) => invokeOperation(app.sessionManager.getOperationRegistry(), 'neo.question.ask', input, { source: 'mcp', sessionId: neo, role: 'neo' });
    const relay = await ask({ kind: 'relay', todoId, text: 'Neo changed the title', options: ['Yes', 'No'] });
    receipts.push(relay);
    assert(relay.kind === 'completed' && (relay.value as { ok?: boolean })?.ok, JSON.stringify(relay));
    const card = (relay.value as { question: { id: string; action: unknown; text: string; options: string[] } }).question;
    assert.deepEqual(card.action, { ...proposed, snapshot });
    assert.deepEqual(card.options, ['Approve', "Don't approve"]);
    assert(card.text.includes(proposed.summary) && card.text.includes(chrome));
    assert(!card.text.includes('Neo changed the title'));
    const neoCall = (name: string, input: unknown) => invokeOperation(app.sessionManager.getOperationRegistry(), name, input, { source: 'mcp', sessionId: neo, role: 'neo' });
    for (const [name, input, reason] of [
      ['neo.question.recordReply', { questionId: card.id, messageId: crypto.randomUUID(), answer: 'Approve' }, 'button_required'],
      ['neo.question.retire', { questionId: card.id, reason: 'Synthetic retirement' }, 'human_decision_required'],
      ['neo.question.ask', { askId, todoId, kind: 'choice', text: 'Replace the action?', options: ['Replace'], replaces: card.id, retireWhen: { pack: 'core', kind: 'evidence', params: { path: join(run, 'not-created') } } }, 'human_decision_required'],
    ] as const) {
      const result = await neoCall(name, input);
      receipts.push(result);
      assert(result.kind === 'completed' && (result.value as { reason?: string }).reason?.startsWith(reason), JSON.stringify(result));
    }
    const persisted = await rpc('neo.question.get', { questionId: card.id });
    assert.equal(persisted.question.state, 'open');
    const answerWakes = () => app.db.getJobQueueRepo().listActiveByPayload('mailbox', {
      'to.sessionId': neo,
      messageUuid: `neo-question:${card.id}`,
    });
    let wakesDuringEffect: number | undefined;
    beforeEffectReply = () => { wakesDuringEffect = answerWakes().length; };
    const openMatter = await rpc('neo.matter.read', { questionId: card.id });
    assert(openMatter.ok, JSON.stringify(openMatter));
    assert.deepEqual(openMatter.entry.questions.find((item: { id: string }) => item.id === card.id).action, { ...proposed, snapshot });
    if (proveCard) {
      await proveBrowser('worker-action-card-web.mjs', { id: card.id, chrome, summary: proposed.summary, tool: proposed.call.tool, token: target.element_token, exactText, windowTitle, recipient, draft });
    } else {
      await rpc('neo.question.answer', { questionId: card.id, answer: ['Approve'] });
    }
    const answered = await rpc('neo.question.get', { questionId: card.id });
    const wakesAfterEffect = answerWakes().length;
    assert.equal(wakesDuringEffect, 0, 'Neo must not wake while the desktop effect is pending');
    assert.equal(wakesAfterEffect, 1, 'Neo wakes once after the outcome is recorded');
    console.log(`PASS approval wake: during effect=${wakesDuringEffect}, after outcome=${wakesAfterEffect}`);
    assert.deepEqual(answered.question.answer, ['Approve']);
    assert.equal(answered.answeredByHuman, true);
    const answeredAsk = await rpc('neo.matter.read', { questionId: card.id });
    assert(answeredAsk.ok, JSON.stringify(answeredAsk));
    assert.deepEqual(answeredAsk.entry.questions.find((item: { id: string }) => item.id === card.id).action, {
      ...proposed,
      snapshot,
      outcome: { done: 'Desktop host confirmed the action.' },
    });
    assert.equal(answered.answerDelivery[0].state, 'pending');
    assert(answered.answerDelivery[0].receipt);
    db.prepare("UPDATE sessions SET session_context = NULL WHERE id = ?").run(worker);
    const [job] = app.jobQueue.dequeue('worker_input', 1);
    assert(job);
    const handlers = (app.jobProcessor as unknown as {
      handlers: Map<string, { handler: (input: typeof job) => Promise<unknown> }>;
    }).handlers;
    await handlers.get('worker_input')!.handler(job);
    const delivery = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
    try {
      await delivery.deliverQuestionAnswers();
    } finally {
      await delivery.dispose();
    }
    const delivered = await rpc('neo.question.get', { questionId: card.id });
    assert.equal(delivered.answerDelivery[0].state, 'accepted');
    const workerMail = app.db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': worker });
    assert.equal(workerMail.length, 1);
    assert.match(JSON.stringify(workerMail[0].payload), /Action outcome: done/);
    console.log('PASS worker delivery: accepted=1 mailbox messages=1');
    const effects = () => requests.filter(({ tool }) => tool && tool !== 'get_window_state');
    const reads = requests.filter(({ tool }) => tool === 'get_window_state').map(
      ({ arguments: input }) => input as {
        session: string; locate?: { element_token: string }; max_elements: number;
      }
    );
    const dispatchedArgs = effects()[0]?.arguments as { session?: string } | undefined;
    const freshRead = reads.find(({ session }) => session === dispatchedArgs?.session);
    const stagingRead = reads.findLast(({ locate }) => !!locate);
    assert(freshRead && stagingRead);
    assert.equal(stagingRead.locate?.element_token, target.element_token);
    assert.equal(stagingRead.max_elements, 600);
    assert.notEqual(stagingRead.session, freshRead.session);
    assert.match(freshRead.session, /^hyperneo-approval-/);
    assert.equal(freshRead.locate, undefined);
    assert.deepEqual(effects().map(({ apps, tool, arguments: input, approvedCard }) => ({
      apps, tool, arguments: input, approvedCard,
    })), [{
      apps: [chrome],
      tool: proposed.call.tool,
      arguments: { ...proposed.call.args, element_token: freshToken, ui_tree_revision: 6, session: freshRead.session },
      approvedCard: card.id,
    }]);
    const effectAudit = await rpc('space.audit.list', { spaceId, sessionId: worker });
    const recordedEffect = effectAudit.entries.map(
      (entry: { paramsSummary: string }) => JSON.parse(entry.paramsSummary)
    ).filter((entry: { approvedCard?: string }) => entry.approvedCard === card.id);
    assert.equal(recordedEffect.length, 1);
    assert.equal(recordedEffect[0].callId, effects()[0].callId);
    const withdrawConsent = () => {
      const seen = JSON.stringify([{ ...appGrant(chrome), seen: 'active' }]);
      db.prepare('UPDATE neo_matters SET desktop_apps = ? WHERE id = ?').run(seen, askId);
      db.prepare('UPDATE neo_todos SET desktop_apps = ? WHERE matter_id = ?').run(seen, askId);
    };
    const refusals = [
      ['recipient', 'context_changed', () => { currentRecipient = 'To: Different Recipient'; }],
      ['draft', 'context_changed', () => { currentDraft = 'Different message'; }],
      ['control', 'target_changed', () => { currentTarget = 'Different control'; }],
      ['ambiguous', 'context_changed', () => { duplicateTarget = true; }],
      ['partial', 'context_incomplete: node_budget', () => { truncated = true; }],
      ['older-driver', 'context_incomplete: unreadable walk_order', () => { olderDriver = true; }],
      ['bundle', 'app_not_in_todo_scope', () => { currentBundle = helper; }],
      ['consent', 'desktop_consent_outdated', withdrawConsent],
      ['consent-during-read', 'desktop_consent_outdated', () => { beforeReadReply = withdrawConsent; }],
      ['slow-host', 'desktop_host_error', () => { windowReplyDelay = 8000; }],
    ] as const;
    for (const [scenario, reason, change] of refusals) {
      const refusingTodo = addFixtureTodo(scenario);
      assert.equal((await report(proposed, 'en', refusingTodo.id)).kind, 'accepted');
      const relayed = await ask({ kind: 'relay', todoId: refusingTodo.id, text: 'Review desktop action', options: [] });
      assert(relayed.kind === 'completed');
      const question = (relayed.value as { question: { id: string } }).question;
      change();
      const started = performance.now();
      await rpc('neo.question.answer', { questionId: question.id, answer: ['Approve'] });
      if (scenario === 'slow-host') {
        const elapsed = Math.round(performance.now() - started);
        console.log(`Slow host approval returned in ${elapsed}ms`);
        assert(elapsed < windowReplyDelay, 'Approval waits past its desktop deadline');
      }
      const refused = await rpc('neo.matter.read', { questionId: question.id });
      assert.deepEqual(refused.entry.questions.find((item: { id: string }) => item.id === question.id).action.outcome, { refused: reason });
      currentRecipient = recipient;
      currentTarget = row.label;
      currentDraft = draft;
      currentBundle = chrome;
      duplicateTarget = false;
      truncated = false;
      olderDriver = false;
      windowReplyDelay = 0;
      beforeReadReply = undefined;
      db.prepare('UPDATE neo_matters SET desktop_apps = ? WHERE id = ?').run(JSON.stringify([appGrant(chrome), appGrant(helper)]), askId);
    }
    const sweeper = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
    try {
      await sweeper.deliverQuestionAnswers();
    } finally {
      await sweeper.dispose();
    }
    assert.equal(effects().length, 1, 'Refused and spent cards must never dispatch on the sweep');

    await app.db.updateGlobalSettings({ language: 'zh-Hans' });
    const localizedTodo = addFixtureTodo('fixture-localized-todo');
    const localized = { ...action, summary: '发送准备好的消息' };
    const localizedReport = await report(localized, 'zh-Hans', localizedTodo.id);
    assert.equal(localizedReport.kind, 'accepted', JSON.stringify(localizedReport));
    const localizedRelay = await ask({ kind: 'relay', todoId: localizedTodo.id, text: 'Review desktop action', options: [] });
    receipts.push(localizedRelay);
    assert(localizedRelay.kind === 'completed' && (localizedRelay.value as { ok?: boolean })?.ok, JSON.stringify(localizedRelay));
    const localizedCard = (localizedRelay.value as { question: { text: string; options: string[] } }).question;
    assert.equal(localizedCard.text, `发送 · ${chrome}\n${localized.summary}`);
    assert.deepEqual(localizedCard.options, ['批准', '不批准']);
    db.prepare('UPDATE sessions SET session_context = ? WHERE id = ?').run(JSON.stringify({ spaceId }), worker);
    await app.db.updateGlobalSettings({ language: 'en' });
    console.log(`PASS worker action card: 2 languages, 1 exact dispatch, ${refusals.length} spent refusals, 3 card mutations refused`);
  }
  if (process.argv.includes('--steps')) {
    const fixture = addFixtureTodo('navigation');
    currentTarget = 'Book now';
    const first = { tool: 'click', label: currentTarget, page: windowTitle, leadsTo: 'Available lots' };
    const plan = { site: 'https://example.org', steps: [first, { tool: 'press_key', label: 'Name', page: 'Details', leadsTo: 'Autofill' }] };
    const proposed = { kind: 'step', app: chrome, summary: 'Find parking', plan,
      call: { tool: 'click', args: { ...tokenTarget, ui_tree_revision: 5 } } };
    for (const label of ['Book and pay', 'PAY', 'Confirm order'])
      assert.equal((await report({ ...proposed, plan: { ...plan, steps: [first, { ...first, label }] } }, 'en', fixture.id)).kind, 'failed');
    assert.equal((await report({ ...proposed, plan: { ...plan, steps: [{ ...first, leadsTo: 'Place_order' }] } }, 'en', fixture.id)).kind, 'failed');
    truncated = true;
    assert.deepEqual(await report(proposed, 'en', fixture.id), { kind: 'rejected', reason: 'context_incomplete: node_budget' });
    truncated = false;
    for (const language of ['zh-Hans', 'en']) {
      const zh = language === 'zh-Hans';
      await app.db.updateGlobalSettings({ language });
      const todo = zh ? addFixtureTodo('navigation-zh') : fixture;
      const staged = await report(proposed, language, todo.id);
      assert.equal(staged.kind, 'accepted', JSON.stringify(staged));
      const relay = await invokeOperation(app.sessionManager.getOperationRegistry(), 'neo.question.ask',
        { kind: 'relay', todoId: todo.id, text: 'Review action', options: [] },
        { source: 'mcp', sessionId: neo, role: 'neo' });
      assert(relay.kind === 'completed');
      const { question } = relay.value as { question: { id: string; text: string; options: string[] } };
      const words = zh ? ['\u8868\u5355\u6b65\u9aa4', '10 \u5206\u949f', '\u70b9\u51fb', '\u6309\u56de\u8f66\u952e'] : ['Form steps', '10 min', 'Click', 'Return'];
      assert.deepEqual(question.options, zh ? ['\u6279\u51c6', '\u4e0d\u6279\u51c6'] : ['Approve', "Don't approve"]);
      for (const detail of [...words, plan.site, windowTitle, 'Book now', 'Available lots', 'Details', 'Name', 'Autofill'])
        assert(question.text.includes(detail), question.text);
      assert(!requests.some(r => r.approvedCard === question.id));
      await rpc('neo.question.answer', { questionId: question.id, answer: [question.options[0]] });
      const effects = requests.filter(r => r.approvedCard === question.id);
      assert.equal(effects.length, 1);
      assert.deepEqual((effects[0] as { stepPlan?: unknown }).stepPlan, plan);
    }
    console.log('PASS step cards=2 languages=2 dispatched=2 commitments refused=4 truncated=1');
  }
  if (process.argv.includes('--question-after')) {
    await app.db.updateGlobalSettings({ language: 'en' });
    const fixture = addFixtureTodo('question-after');
    const click = {
      ...action,
      kind: 'delete',
      summary: 'Press YES to delete the fixture item',
      call: { tool: 'click', args: { ...windowIdentity, element_token: action.call.args.element_token, ui_tree_revision: args.ui_tree_revision } },
    };
    const question = () => send({ to: neo, kind: 'question', text: 'The dialog is open. Was YES approved?', question: {
      todoId: fixture.id, title: 'Was YES approved?', options: ['Approved', 'Send it again'], language: 'en',
    } });
    assert.equal((await report(click, 'en', fixture.id)).kind, 'accepted');
    const followUp = await question();
    const note = await send({ to: neo, kind: 'blocked', text: 'The dialog is open and waits for the YES card.' });
    const relay = await invokeOperation(app.sessionManager.getOperationRegistry(), 'neo.question.ask',
      { kind: 'relay', todoId: fixture.id, text: 'Press YES?', options: ['Approve', "Don't approve"] },
      { source: 'mcp', sessionId: neo, role: 'neo' });
    receipts.push(relay);
    assert(relay.kind === 'completed' && (relay.value as { ok?: boolean })?.ok, JSON.stringify(relay));
    const card = (relay.value as { question: { id: string; action?: { summary: string } } }).question;
    const later = await question();
    const start = requests.length;
    await rpc('neo.question.answer', { questionId: card.id, answer: ['Approve'] });
    const clicks = requests.slice(start).filter(({ tool }) => tool === 'click');
    console.log(`plain question after the request: ${followUp.kind} ${followUp.reason ?? ''}`);
    console.log(`card carries the click: ${!!card.action}; clicks sent after Approve: ${clicks.length}`);
    assert.equal(card.action?.summary, click.summary);
    assert.deepEqual(clicks.map(({ approvedCard }) => approvedCard), [card.id]);
    assert.equal(followUp.kind, 'rejected');
    assert.match(followUp.reason ?? '', /^approval_waiting:/);
    assert.equal(note.kind, 'accepted', JSON.stringify(note));
    assert.equal(later.kind, 'accepted', JSON.stringify(later));
    console.log('PASS question after a request: click kept=1 clicks sent=1 later question accepted=1');
  }
  if (proveStaleClick) {
    await app.db.updateGlobalSettings({ language: 'en' });
    const click = {
      ...action,
      kind: 'delete',
      summary: 'Remove the fixture item',
      call: { tool: 'click', args: { ...windowIdentity, element_token: action.call.args.element_token, ui_tree_revision: args.ui_tree_revision } },
    };
    const outcomes = [
      ['queued expiry', { not_done: 'approval_expired' }, 1],
      ['queued read', { done: 'Desktop host confirmed the action.' }, 1],
      ['queued', { done: 'Desktop host confirmed the action.' }, 2],
      ['queued drift', { not_done: 'context_changed' }, 1],
      ['same target', { done: 'Desktop host confirmed the action.' }, 2],
      ['missing target', { not_done: 'target_changed' }, 1],
      ['ambiguous target', { not_done: 'target_unverified' }, 1],
      ['changed context', { not_done: 'context_changed' }, 1],
      ['stale again', { not_done: 'stale_revision' }, 2],
      ['input may have been sent', { not_done: 'stale_revision' }, 1],
      ['approved keypress', { done: 'Desktop host confirmed the action.' }, 2],
    ] as const;
    for (const [scenario, outcome, expectedAttempts] of outcomes) {
      revision = 6;
      currentToken = freshToken;
      currentTarget = row.label;
      currentDraft = draft;
      duplicateTarget = false;
      const fixture = addFixtureTodo(scenario);
      const proposed = scenario === 'approved keypress' ? action : click;
      const staged = await report(proposed, 'en', fixture.id);
      assert.equal(staged.kind, 'accepted', JSON.stringify(staged));
      const relay = await invokeOperation(app.sessionManager.getOperationRegistry(), 'neo.question.ask',
        { kind: 'relay', todoId: fixture.id, text: 'Review action', options: [] },
        { source: 'mcp', sessionId: neo, role: 'neo' });
      assert(relay.kind === 'completed');
      const { question } = relay.value as { question: { id: string } };
      const start = requests.length;
      let attempts = 0;
      let dispatched = 0;
      const resumed = Promise.withResolvers<void>();
      const started = performance.now();
      if (scenario === 'queued read') {
        hostRefusal = 'desktop_queued';
        beforeReadReply = () => {
          if (performance.now() - started > 11000) hostRefusal = null;
        };
      }
      beforeEffectReply = () => {
        if (scenario === 'queued read') {
          resumed.resolve();
          attempts++;
          dispatched++;
          return;
        }
        if (++attempts === 1) {
          revision = 7;
          currentToken = 's00000007:3';
          if (scenario === 'missing target') currentTarget = 'Different control';
          if (scenario === 'ambiguous target') duplicateTarget = true;
          if (scenario === 'changed context' || scenario === 'queued drift') currentDraft = 'Different message';
        } else if (scenario !== 'stale again') {
          dispatched++;
          return;
        }
        return { reason: scenario.startsWith('queued') ? 'desktop_queued' : 'stale_revision', dispatched: scenario === 'input may have been sent' };
      };
      const expiresAt = Date.now() + 800;
      if (scenario === 'queued expiry')
        db.prepare('UPDATE neo_questions SET created_at = ? WHERE id = ?').run(expiresAt - 600000, question.id);
      const answer = await rpc('neo.question.answer', { questionId: question.id, answer: ['Approve'] });
      if (scenario === 'queued read') {
        const elapsed = performance.now() - started;
        assert(elapsed < 9000, `Approval blocked for ${elapsed}ms`);
        assert.equal(answer.accepted, true);
        assert.equal(answer.jobId, question.id);
        assert.equal(answer.question.state, 'answered');
        assert.equal(attempts, 0);
        assert.equal(app.db.getJobQueueRepo().listActiveByPayload('mailbox', {
          'to.sessionId': neo, messageUuid: `neo-question:${question.id}`,
        }).length, 0);
        const sweep = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
        try {
          await sweep.deliverQuestionAnswers();
          assert.equal(hostRefusal, 'desktop_queued', 'Shared sweep waited for desktop release');
        } finally {
          await sweep.dispose();
        }
        hostRefusal = null;
        beforeReadReply = undefined;
        const guard = setTimeout(() => resumed.reject(new Error('Queued input never resumed')), 5000);
        await resumed.promise;
        clearTimeout(guard);
        console.log(`PASS queued approval returned in ${Math.round(elapsed)}ms before desktop release`);
      }
      const matter = await rpc('neo.matter.read', { questionId: question.id });
      const card = matter.entry.questions.find((item: { id: string }) => item.id === question.id);
      assert.deepEqual(card.action.outcome, outcome, scenario);
      if (scenario === 'queued expiry') {
        const calls = requests.slice(start).filter(read => read.approvedCard === question.id);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].dispatchByMs, expiresAt);
      }
      assert.equal(attempts, expectedAttempts, scenario);
      assert.equal(dispatched, ['same target', 'queued', 'queued read', 'approved keypress'].includes(scenario) ? 1 : 0, scenario);
      if (scenario === 'same target' || scenario === 'queued') {
        const [read, firstClick, refresh, secondClick] = requests.slice(start);
        assert.deepEqual(requests.slice(start).map(({ tool }) => tool), ['get_window_state', 'click', 'get_window_state', 'click']);
        const session = (refresh.arguments as { session: string }).session;
        assert.notEqual(session, (read.arguments as { session: string }).session);
        assert.equal(firstClick.approvedCard, question.id);
        assert.equal(secondClick.approvedCard, question.id);
        assert.deepEqual(secondClick.arguments, { ...windowIdentity, element_token: currentToken, ui_tree_revision: revision, session });
      }
      if (scenario === 'approved keypress')
        assert.deepEqual(requests.slice(start).map(({ tool }) => tool), ['get_window_state', 'press_key', 'get_window_state', 'press_key']);
      console.log(`PASS stale approval ${scenario}: cards=1 attempts=${attempts} confirmed inputs=${dispatched}`);
    }
    beforeEffectReply = undefined;
    beforeReadReply = undefined;
    const live = addFixtureTodo('live');
    assert.equal((await report(click, 'en', live.id)).kind, 'accepted');
    const relay = await invokeOperation(app.sessionManager.getOperationRegistry(), 'neo.question.ask',
      { kind: 'relay', todoId: live.id, text: 'Review action', options: [] },
      { source: 'mcp', sessionId: neo, role: 'neo' });
    assert(relay.kind === 'completed');
    const { question } = relay.value as { question: { id: string } };
    const start = requests.length;
    const notices = () => db.prepare("SELECT sequence FROM neo_publications WHERE payload_json LIKE '%already using the desktop%'").all().length;
    const initialNotices = notices();
    assert(initialNotices > 0);
    let reads = 0;
    const sweeps = (count: number, check: () => boolean) => new Promise<void>((resolve, reject) => {
      const guard = setTimeout(() => reject(new Error(`Sweep stalled after ${reads} reads`)), 15000);
      const target = reads + count;
      const poll = setInterval(() => {
        if (reads < target && !check()) return;
        clearInterval(poll);
        clearTimeout(guard);
        resolve();
      }, 50);
    });
    beforeReadReply = () => {
      reads++;
      hostRefusal = reads === 2 ? 'desktop_queued' : reads === 3 ? 'desktop_host_error' : null;
    };
    const retired = () => store.getQuestion(question.id)?.state === 'retired';
    currentRecipient = 'To: Example Recipient (online)';
    await sweeps(4, retired);
    assert.equal(store.getQuestion(question.id)?.state, 'open');
    console.log(`PASS unrelated text: card open after ${reads} sweep reads, two of them refused`);
    currentRecipient = recipient;
    currentPath = '/archive';
    await sweeps(Number.POSITIVE_INFINITY, retired);
    beforeReadReply = undefined;
    hostRefusal = null;
    const old = (await rpc('neo.question.get', { questionId: question.id })).question;
    assert.equal(old.state, 'retired');
    assert.equal(old.retiredReason, 'page changed, the worker will ask again');
    assert.equal(old.replacedBy ?? null, null);
    const matter = await rpc('neo.matter.read', { questionId: question.id });
    const open = matter.entry.questions.filter((card: { state: string; todoId: string }) => card.state === 'open' && card.todoId === live.id);
    assert.equal(open.length, 0);
    assert.equal(notices(), initialNotices);
    await rpc('neo.question.answer', { questionId: question.id, answer: ['Approve'] }).catch(() => undefined);
    assert.equal(requests.slice(start).filter(read => read.approvedCard).length, 0);
    currentPath = '/inbox';
    console.log(`PASS changed page path: retired=1 copies=0 open=0 inputs=0 reads=${reads}`);
    const aged = addFixtureTodo('aged');
    assert.equal((await report(click, 'en', aged.id)).kind, 'accepted');
    const second = await invokeOperation(app.sessionManager.getOperationRegistry(), 'neo.question.ask',
      { kind: 'relay', todoId: aged.id, text: 'Review action', options: [] },
      { source: 'mcp', sessionId: neo, role: 'neo' });
    assert(second.kind === 'completed');
    const expiring = (second.value as { question: { id: string } }).question.id;
    const expired = () => store.getQuestion(expiring)?.state === 'retired';
    reads = 0;
    beforeReadReply = () => { reads++; };
    await sweeps(2, expired);
    assert.equal(store.getQuestion(expiring)?.state, 'open');
    db.prepare('UPDATE neo_questions SET created_at = ? WHERE id = ?').run(Date.now() - 600_000, expiring);
    await sweeps(Number.POSITIVE_INFINITY, expired);
    beforeReadReply = undefined;
    const closed = (await rpc('neo.question.get', { questionId: expiring })).question;
    assert.equal(closed.retiredReason, 'approval expired after 10 minutes, the worker will ask again');
    console.log('PASS unchanged page: card open until ten minutes, then retired as expired');
    for (const [removed, page] of [[false, plates], [true, plates], [true, [plates[0], plates[1], plates[1]]]] as const) {
      const twin = page[1] === page[2];
      liveRows = [...page];
      const garage = addFixtureTodo(`garage-${removed}-${twin}`);
      assert.equal((await report(click, 'en', garage.id)).kind, 'accepted');
      const asked = await invokeOperation(app.sessionManager.getOperationRegistry(), 'neo.question.ask',
        { kind: 'relay', todoId: garage.id, text: 'Review action', options: [] },
        { source: 'mcp', sessionId: neo, role: 'neo' });
      assert(asked.kind === 'completed');
      const cardId = (asked.value as { question: { id: string } }).question.id;
      const shut = () => store.getQuestion(cardId)?.state !== 'open';
      const from = liveSecond;
      reads = 0;
      beforeReadReply = () => { reads++; };
      if (removed) liveRows = page.toSpliced(1, 1);
      await sweeps(removed ? Number.POSITIVE_INFINITY : 5, shut);
      beforeReadReply = undefined;
      const swept = store.getQuestion(cardId);
      assert.equal(swept?.state, removed ? 'retired' : 'open', swept?.retiredReason);
      if (!removed) {
        await rpc('neo.question.answer', { questionId: cardId, answer: ['Approve'] });
        const [pressed, ...more] = requests.filter(read => read.approvedCard === cardId);
        assert.equal(more.length, 0);
        const input = pressed.arguments as { element_token: string; ui_tree_revision: number };
        assert(input.ui_tree_revision > from + 5);
        assert.equal(input.element_token, `s${String(input.ui_tree_revision).padStart(8, '0')}:7`);
        const { entry } = await rpc('neo.matter.read', { questionId: cardId });
        const done = entry.questions.find((item: { id: string }) => item.id === cardId);
        assert.deepEqual(done.action.outcome, { done: 'Desktop host confirmed the action.' });
      }
      console.log(removed ? `PASS live page: card retired when its row is gone${twin ? ' and one with the same text stays' : ''}`
        : `PASS live page: card open after ${reads} reads with ${reads} revisions, then one click on its own row`);
    }
    liveRows = undefined;
  }
  const deleteWeb = process.argv.includes('--delete-web');
  if (deleteWeb || process.argv.includes('--delete-dialog')) {
    const item = 'Project Alpha';
    const confirm = { item, texts: ['Delete Project Alpha?'], buttons: ['Cancel', 'Yes'], press: 'Yes' };
    const proposal = {
      kind: 'delete', app: chrome, summary: 'Remove the selected project', confirm,
      call: { tool: 'click', args: { ...tokenTarget, ui_tree_revision: 5 } },
    };
    for (const invalid of [
      { ...proposal, kind: 'send' }, { ...proposal, call: action.call },
      { ...proposal, confirm: { ...confirm, press: 'Continue' } },
      { ...proposal, confirmText: 'Untrusted' },
    ]) assert.equal((await report(invalid)).kind, 'failed');
    const plain = ['duplicate item', 'wrong row', 'missing token', 'open sheet', 'no diagnostics',
      'unreadable container', 'hidden row', 'long text', 'many buttons'];
    const cases = ['host expired', 'changed before delete', 'changed before retry', ...plain, 'exact', 'web table', 'web text changed', 'other window root', 'changed label', 'changed role', 'no depth', 'missing text', 'changed value', 'empty token', 'no button', 'stale delete', 'decline', 'broader', 'extra text', 'two sheets',
      'duplicate yes', 'preexisting', 'unknown role', 'truncated', 'degraded', 'no dialog',
      'wrong pid', 'wrong window', 'wrong app', 'outside button', 'reordered', 'replaced',
      'missing located', 'stale locate', 'lost delete', 'lost yes', 'missing dispatch', 'stale yes',
      'early', 'matching expired', 'late', 'queue expired', 'disconnected'];
    for (const scenario of deleteWeb ? ['exact', 'missing token', 'decline'] : cases) {
      const fixture = addFixtureTodo('dialog-' + scenario);
      const combined = !plain.includes(scenario);
      const drift = ['changed before delete', 'changed before retry', 'preexisting'].includes(scenario);
      const stale = ['stale delete', 'changed before retry'].includes(scenario);
      const expected = ['exact', 'web table', 'stale delete', 'early'].includes(scenario) ? 2 : drift || scenario === 'decline' ? 0 : 1;
      let clicks = 0;
      let attempts = 0;
      let reads = 0;
      let now = performance.now();
      const original = performance.now;
      performance.now = () => now;
      const start = requests.length;
      dialogHost = (read, socket) => {
        const observing = read.tool === 'get_window_state';
        const after = clicks > 0;
        const reply = (structuredContent: unknown, reason: string | null = null) => socket.end(JSON.stringify({
          ok: true, result: { call_id: read.callId, class: observing ? 'observe' : 'input',
            bundle_id: after && scenario === 'wrong app' ? helper : chrome,
            decision: reason ? 'refused' : 'allowed', reason, structuredContent,
            dispatched: after && scenario === 'missing dispatch' && !observing ? undefined : !reason },
        }) + '\n');
        if (!observing) {
          attempts++;
          if (scenario === 'host expired' && after && read.dispatchByMs !== undefined && read.dispatchByMs <= Date.now() + 100)
            return reply({}, 'desktop_timeout');
          if ((stale && attempts === 1) || (scenario === 'stale yes' && after))
            return reply({}, 'stale_revision');
          if ((!after && scenario === 'lost delete') || (after && scenario === 'lost yes')) return socket.end();
          if (!(after && scenario === 'missing dispatch')) clicks++;
          return reply({ effect: 'confirmed' });
        }
        const watching = store.openActionCards().some(card => card.todoId === fixture.id);
        if (!watching) reads++;
        if (after && scenario === 'stale locate') return reply({}, 'stale_token');
        if (after && scenario === 'disconnected') host.close();
        if (after && ['host expired', 'early', 'late', 'matching expired', 'queue expired'].includes(scenario)) {
          now += scenario === 'late' ? 5100 : 4900;
          let checks = 0;
          if (scenario === 'matching expired' || scenario === 'queue expired')
            performance.now = () => now + (++checks > (scenario === 'queue expired' ? 2 : 0) ? 100 : 0);
        }
        const frame = { x: 0, y: 0, w: 250, h: 40 };
        const rows: Record<string, unknown>[] = [
          { role: 'AXWindow', label: 'Projects', depth: 0 },
          { role: 'AXRow', label: item, depth: 1, frame, element_token: scenario === 'missing token' ? undefined : 's0000000' + reads + ':1' },
          { role: 'AXButton', label: 'DELETE', depth: 2, element_token: 's0000000' + reads + ':2',
            frame: { x: 100, y: scenario === 'wrong row' ? 45 : 5, w: 40, h: 20 } },
        ];
        if (scenario.startsWith('web')) {
          rows[1] = { role: 'AXGroup', depth: 1, frame, element_token: rows[1].element_token };
          rows.splice(2, 0, { role: 'AXStaticText', depth: 2, value: after && scenario === 'web text changed' ? 'Project Beta' : item });
        }
        if ((scenario === 'changed before delete' && reads === 2) || (scenario === 'changed before retry' && reads === 3))
          rows[1].label = 'Project Beta';
        if (scenario === 'duplicate item' || scenario === 'wrong row')
          rows.push({ ...rows[1], label: scenario === 'wrong row' ? 'Beta' : item, frame: { ...frame, y: 40 }, element_token: 's00000001:3' });
        const sheet = { role: 'AXSheet', label: 'Confirm', depth: 1 };
        if (scenario === 'open sheet' || (scenario === 'preexisting' && reads === 2)) rows.push(sheet);
        if (scenario === 'unreadable container') rows.push({ ...sheet, role: 'AXUnknown' });
        if (after && scenario !== 'no dialog') {
          if (scenario === 'other window root') rows.push({ role: 'AXWindow', depth: 0 });
          if (scenario === 'changed label') rows[1].label = 'Beta';
          if (scenario === 'changed role') rows[1].role = 'AXGroup';
          if (scenario === 'no depth') delete rows[1].depth;
          rows.push({ ...sheet, role: scenario === 'unknown role' ? 'AXUnknown' : sheet.role });
          rows.push({ role: 'AXStaticText', depth: 2, value: scenario === 'broader' ? 'Delete everything, including Project Alpha?' : confirm.texts[0] });
          if (scenario === 'missing text') rows.pop();
          if (scenario === 'changed value') rows[rows.length - 1].label = 'Delete everything?';
          if (scenario === 'extra text') rows.push({ role: 'AXStaticText', depth: 2, label: 'And all other projects' });
          const buttons = scenario === 'reordered' ? ['Yes', 'Cancel'] : scenario === 'duplicate yes' ? ['Cancel', 'Yes', 'Yes'] : confirm.buttons;
          buttons.forEach((label, index) => rows.push({ role: 'AXButton', label,
            depth: scenario === 'outside button' && index === 1 ? 1 : 2, element_token: 's0000000' + reads + ':' + (index + 3) }));
          if (scenario === 'empty token') rows[rows.length - 1].element_token = '';
          if (scenario === 'no button') rows.pop();
          if (scenario === 'two sheets') rows.push(sheet);
        }
        rows.forEach((row, i) => { row.walk_order = i; });
        return reply({
          ...windowIdentity, ...(after && scenario === 'wrong pid' && { pid: 51 }),
          ...(after && scenario === 'wrong window' && { window_id: 9 }),
          window_title: 'Projects', window_bounds: { x: 0, y: 0 }, screenshot_scale: 1,
          ui_tree_revision: reads, truncated: after && scenario === 'truncated', degraded: after && scenario === 'degraded',
          nodes_visited: scenario === 'no diagnostics' ? undefined : rows.length + Number(scenario === 'hidden row'),
          located: reads === 1 ? 2 + Number(scenario.startsWith('web')) : after && !['missing located', 'replaced'].includes(scenario) ? 1 : undefined,
          elements: rows.filter(row => row.element_token), observations: rows.filter(row => !row.element_token),
        });
      };
      try {
        const proposed = scenario === 'long text' ? { ...confirm, texts: [item.repeat(20)] }
          : scenario === 'many buttons' ? { ...confirm, buttons: [...confirm.buttons, '1','2','3','4','5'] } : confirm;
        let staged = await report({ ...proposal, confirm: proposed }, 'en', fixture.id);
        if (!combined) {
          assert.match(staged.reason, /^delete_row_unverified:/, scenario);
          reads = 0;
          staged = await report({ ...proposal, confirm: undefined }, 'en', fixture.id);
        }
        assert.equal(staged.kind, 'accepted', JSON.stringify({ scenario, staged }));
        const relay = await invokeOperation(app.sessionManager.getOperationRegistry(), 'neo.question.ask',
          { kind: 'relay', todoId: fixture.id, text: 'Review', options: [] }, { source: 'mcp', sessionId: neo, role: 'neo' });
        assert(relay.kind === 'completed');
        const card = (relay.value as { question: { id: string; text: string; action: { confirm?: unknown; confirmText?: string } } }).question;
        assert.deepEqual(card.action.confirm, combined ? confirm : undefined, scenario);
        if (combined) {
          for (const part of [...confirm.buttons, ...confirm.texts]) assert(card.text.includes(part));
          assert(card.action.confirmText?.includes(item) && card.action.confirmText.includes('Yes'));
        }
        const answer = { questionId: card.id, answer: [scenario === 'decline' ? "Don't approve" : 'Approve'] };
        if (scenario === 'exact') {
          const missed = await rpc('neo.question.answer', answer);
          assert.equal(missed.reason, 'needs_second_confirmation');
          assert.equal((await rpc('neo.question.get', { questionId: card.id })).question.state, 'open');
          assert.equal(attempts, 0);
        }
        const input = { ...answer, ...(combined && scenario !== 'decline' && { confirmedCombined: true }) };
        if (deleteWeb) {
          await proveBrowser('worker-delete-web.mjs', { id: card.id, confirmText: card.action.confirmText, answer: input });
        } else await rpc('neo.question.answer', input);
        if (scenario === 'exact') {
          await rpc('neo.question.answer', input);
          const audit = await rpc('space.audit.list', { spaceId, sessionId: worker });
          const clicks = audit.entries.map((entry: { paramsSummary: string }) => JSON.parse(entry.paramsSummary))
            .filter((entry: { approvedCard: string; tool: string }) => entry.approvedCard === card.id && entry.tool === 'click');
          assert.equal(clicks.length, 2);
          assert.notEqual(clicks[0].callId, clicks[1].callId);
          receipts.push(clicks);
        }
        const matter = await rpc('neo.matter.read', { questionId: card.id });
        const stored = matter.entry.questions.find((q: { id: string }) => q.id === card.id);
        assert.equal(stored.state, 'answered', scenario);
        const outcome = stored.action.outcome;
        const uncertain = ['lost yes', 'missing dispatch'].includes(scenario);
        if (drift) assert.equal(outcome.refused ?? outcome.not_done, 'context_changed', scenario);
        if (scenario === 'host expired') assert.equal(outcome.followup, 'refused:desktop_timeout', scenario);
        if (expected === 2) assert.equal(outcome.followup, 'done', scenario);
        else if (uncertain) assert.equal(outcome.followup, 'uncertain', scenario);
        else if (combined && expected && scenario !== 'lost delete') assert.match(outcome.followup, /^refused:/, scenario);
        assert.equal(clicks, scenario === 'lost delete' ? 0 : expected, scenario);
        assert.equal(attempts, expected + Number(uncertain || scenario === 'stale yes' || stale || scenario === 'host expired'), scenario);
        assert.equal(reads, scenario === 'decline' ? 1 : 2 + Number(stale) + Number(combined && !drift && scenario !== 'lost delete'), scenario);
        const calls = requests.slice(start);
        for (const call of calls.filter(call => call.tool === 'click')) assert.equal(call.approvedCard, card.id);
        if (expected === 2) {
          const [before, , after, yes] = calls.slice(-4);
          const previous = before.arguments as { session: string };
          const next = after.arguments as { session: string; locate: unknown; verbose: boolean };
          assert(next.verbose);
          assert.notEqual(previous.session, next.session);
          assert.deepEqual(next.locate, { session: previous.session, element_token: 's0000000' + (reads - 1) + ':1' });
          assert.deepEqual(yes.arguments, { ...windowIdentity, element_token: 's0000000' + reads + ':4', ui_tree_revision: reads, session: next.session });
        }
        receipts.push({ scenario, outcome, attempts, clicks, reads });
        console.log('PASS', scenario, 'cards=1', 'attempts=' + attempts, 'confirmed=' + clicks, JSON.stringify(outcome));
      } finally {
        performance.now = original;
        dialogHost = undefined;
      }
    }
  }
  if (proveRevision) {
    currentBundle = safari;
    const grant = JSON.stringify([appGrant(safari)]);
    db.prepare('UPDATE neo_matters SET desktop_apps = ? WHERE id = ?').run(grant, askId);
    db.prepare('UPDATE neo_todos SET desktop_apps = ? WHERE id = ?').run(grant, todoId);
    const start = requests.length;
    const registry = app.sessionManager.getOperationRegistry();
    const read = async () => {
      const result = await invokeOperation(registry, 'desktop.call', { tool: 'get_window_state', args: windowIdentity },
        { source: 'mcp', sessionId: worker, role: 'direct_task_worker' });
      assert(result.kind === 'completed');
      return result.value as { content?: { text: string }[]; structuredContent: { ui_tree_revision?: number } };
    };
    legacy = true;
    const old = await read();
    assert.match(old.content?.[0].text ?? '', /ui_tree_revision.*HyperNeo Desktop 0\.68\.0/);
    const save = (ui_tree_revision: number) => report({
      kind: 'account', app: safari, summary: 'Save fixture',
      call: { tool: 'click', args: { ...windowIdentity, x: 10, y: 10, ui_tree_revision } },
    });
    const incomplete = await save(5);
    assert.equal(incomplete.kind, 'rejected');
    assert.match(incomplete.reason ?? '', /ui_tree_revision.*Desktop 0\.68\.0.*aaaaaaa.*driver unknown.*[Uu]pdate/);
    driverVersion = '0.77.0';
    hostRefusal = 'driver_error';
    const token = await report({ ...action, app: safari, call: { tool: 'click', args: { ...windowIdentity, element_token: 's00000005:1', ui_tree_revision: 5 } } });
    hostRefusal = null;
    assert.equal(token.kind, 'rejected');
    assert.match(token.reason ?? '', /driver_error.*element_token.*Desktop 0\.68\.0.*driver 0\.77\.0/);
    legacy = false;
    const { ui_tree_revision } = (await read()).structuredContent;
    assert.equal(ui_tree_revision, 1797349504770123);
    const result = await save(ui_tree_revision);
    assert.equal(result.kind, 'accepted', JSON.stringify(result));
    const relay = await invokeOperation(registry, 'neo.question.ask', { kind: 'relay', todoId, text: 'Save?', options: ['Yes', 'No'] },
      { source: 'mcp', sessionId: neo, role: 'neo' });
    assert(relay.kind === 'completed');
    const { question } = relay.value as { question: { id: string; action: { snapshot: { target: { label: string } } } } };
    const card = (await rpc('neo.question.get', { questionId: question.id })).question;
    assert.equal(card.state, 'open');
    assert.equal(question.action.snapshot.target.label, 'SAVE');
    assert.deepEqual(requests.slice(start).map(({ tool }) => tool), Array(5).fill('get_window_state'));
    console.log('PASS legacy warnings=1 incomplete refusals=1 token refusals=1 reads=5 open SAVE cards=1 effect calls=0');
  }
} finally {
  if (host.listening) await new Promise<void>((resolve) => host.close(() => resolve()));
  await app.cleanup();
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify({ receipts, requests }, null, 2));
  writeFileSync(join(run, 'evidence/cleanup.json'), JSON.stringify({ stopped: true }));
}
