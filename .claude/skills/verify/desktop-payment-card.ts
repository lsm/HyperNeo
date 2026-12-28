process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import type { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';

const [dataDir, pid, windowId] = process.argv.slice(2);
assert.equal(dataDir, process.env.HOME);
assert.match(dataDir, /\/dh-[^/]+$/);
assert.equal(process.env.NODE_ENV, 'test');
process.env.HYPERNEO_DATA_DIR = dataDir;
const evidence = process.env.EVIDENCE;
assert(evidence, 'Set EVIDENCE to a folder for the screenshots');
mkdirSync(evidence, { recursive: true });
const dist = resolve(process.env.VERIFY_WEB_DIST ?? 'packages/web/dist');
assert(existsSync(join(dist, 'neo/index.html')), 'Build web before this journey');
writeFileSync(join(dataDir, 'runtime.json'), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));

const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const { readDesktopAppBuild } = await import('../../../packages/daemon/src/lib/desktop/app-build.ts');
const { sessionDoorPath } = await import('../../../packages/daemon/src/lib/messaging/session-door.ts');
const { registerOperationMcpTools } = await import('../../../packages/daemon/src/lib/operations/mcp-server.ts');
const { invokeOperation } = await import('../../../packages/daemon/src/lib/operations/invoke.ts');
const { readLocalCredential } = await import('../../../packages/daemon/src/lib/pairing/local-credential.ts');
const { saveNeoPackPreference } = await import('../../../packages/daemon/src/lib/neo/preferences.ts');
const { createWebSocketHandlers } = await import('../../../packages/daemon/src/routes/setup-websocket.ts');
const { NeoAskTodoRepository } = await import('../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts');
const { NeoRepository } = await import('../../../packages/daemon/src/storage/repositories/neo-repository.ts');
const { NeoTodoSessionRepository } = await import('../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts');

const work = join(dataDir, 'work');
const paymentPage = join(work, 'payment-page');
const neo = `neo:${crypto.randomUUID()}`;
const worker = 'worker-a';
const askId = 'fixture-ask';
const finder = 'com.apple.finder';
const page = (change: string) => writeFileSync(join(work, 'click-revision'), change);
writeFileSync(paymentPage, '');
writeFileSync(join(work, 'payment-choices'), '');
writeFileSync(join(work, 'button-label'), 'Submit invoice');
page('');

function send(input: unknown) {
  return new Promise<unknown>((done, reject) => {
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

const config = getConfig({ port: 0, host: '127.0.0.1', dbPath: join(dataDir, 'daemon.db'), workspaceRoot: dataDir });
const app = await createDaemonApp({ config, verbose: false });
try {
  await app.spaceRuntimeService.ready();
  const checked = (await readDesktopAppBuild(dataDir))?.features.includes('paymentRead');
  assert(checked, 'the host lists paymentRead');
  const db = app.db.getDatabase();
  for (const [id, path] of [[neo, dataDir], [worker, work]])
    db.prepare(`INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?, ?, ?, '2026-12-18T00:00:00Z', '2026-12-18T00:00:00Z', 'active', '{}', '{}')`).run(id, id, path);
  db.prepare('UPDATE sessions SET session_context = ? WHERE id = ?').run(JSON.stringify({ spaceId: 'fixture-space' }), worker);
  new NeoRepository(db).reserveBinding({ sessionId: neo, projectId: null, kind: 'neo' });
  const store = new NeoAskTodoRepository(db);
  store.openMatter({ id: askId, sessionId: neo, projectId: null, originMessageId: null, title: 'Pay the invoice', request: 'Pay the invoice', createdAt: 1 });
  const grant = JSON.stringify([{ bundleId: finder, name: 'Finder', seen: 'all' }]);
  db.prepare('UPDATE neo_matters SET desktop_apps = ? WHERE id = ?').run(grant, askId);
  const prefer = (value: string) => saveNeoPackPreference(db, 'delegation', { kind: 'global', key: '' }, 'payment', value, Date.now());
  const stated = { amount: '42.00', currency: 'USD', method: '4242' };
  const submission = 'Submit invoice 7 without payment.';
  const start = (todoId: string) => {
    store.addTodo(todoId, askId, { title: todoId, doneWhen: 'Paid', instruction: null, check: null, named: null }, 1);
    new NeoTodoSessionRepository(db).bind(todoId, { adapter: 'hyperneo', id: worker }, 2);
    db.prepare("UPDATE neo_todos SET state = 'doing', approved_at = 2, desktop_apps = ? WHERE id = ?").run(grant, todoId);
  };
  const report = (todoId: string, payment?: object, kind = 'payment') => {
    const args = { pid: Number(pid), window_id: Number(windowId), ui_tree_revision: 1, element_token: 's00000001:0' };
    const action = { kind, app: finder, summary: kind === 'account' ? submission : 'Pay invoice 7', call: { tool: 'click', args }, ...(payment && { payment }) };
    return send({ to: neo, kind: 'question', text: 'Ready to pay.', question: { todoId, title: 'Approve payment?', options: ['Approve', 'Decline'], language: 'en', action } });
  };
  const relayCard = async (todoId: string) => {
    const relay = await invokeOperation(app.sessionManager.getOperationRegistry(), 'neo.question.ask', { kind: 'relay', todoId, text: 'Approve payment?', options: ['Approve', 'Decline'] }, { source: 'mcp', sessionId: neo, role: 'neo' });
    assert(relay.kind === 'completed', JSON.stringify(relay));
    return (relay.value as { question: { id: string } }).question.id;
  };
  const card = async (todoId: string, kind = 'payment') => {
    const reported = await report(todoId, kind === 'payment' ? stated : undefined, kind);
    assert.equal((reported as { kind: string }).kind, 'accepted', JSON.stringify(reported));
    return relayCard(todoId);
  };
  const outcome = async (id: string) => {
    for (let tries = 0; tries < 100; tries++) {
      const saved = store.getQuestion(id)?.action?.outcome;
      if (saved) return saved;
      await Bun.sleep(200);
    }
    throw new Error(`No outcome: ${JSON.stringify(store.getQuestion(id))}`);
  };

  start('first');
  prefer('fillStop');
  const left = JSON.stringify(await report('first', stated));
  assert(left.includes('payment_left_to_human'), left);
  assert.equal(store.listQuestions(askId).length, 0);
  console.log('the human presses the last button: no card (payment_left_to_human)');
  prefer('confirmed');
  for (const [name, payment, reason] of [
    ['a card that states another amount', { ...stated, amount: '24.00' }, 'payment_not_verified'],
    ['a card that states the unselected method', { ...stated, method: '1111' }, 'payment_not_verified'],
  ] as const) {
    const reply = JSON.stringify(await report('first', payment));
    assert(reply.includes(reason), `${name}: ${reply}`);
    assert.equal(store.listQuestions(askId).length, 0, name);
    console.log(`${name}: no card (${reason})`);
  }

  const tools = new Map<string, ReturnType<typeof createOperationMcpHandler>>();
  const registration = await app.sessionManager.getSession(worker)!.getOperationMcpRegistration();
  registration[3] = 'desktop';
  registerOperationMcpTools((name, _description, _schema, call) => tools.set(name, call), ...registration);
  const use = async (name: string, args: object) => (await tools.get(name)!(args)).content[0].text;
  const terms = ['Accept the service terms', 'I agree to the privacy agreement', 'I consent to paperless delivery'];
  const termsFile = join(work, 'payment-terms.json');
  writeFileSync(termsFile, JSON.stringify(terms.map((label) => ({ label, value: '0' }))));
  const summary = `Submit invoice 7 and pay $42.00. Checked: ${terms.join(', ')}.`;
  const early = await use('ask_permission', { summary });
  assert(early.startsWith('Nothing to approve'), early);
  const target = { pid: Number(pid), window_id: Number(windowId) };
  const read = async () => JSON.parse(await use('get_window_state', target)).structuredContent;
  const click = async (seen: Awaited<ReturnType<typeof read>>, label: string, effect: string) => {
    const { element_token } = seen.elements.find((row: { label?: string }) => row.label === label);
    return JSON.parse(await use('click', { ...target, ui_tree_revision: seen.ui_tree_revision, element_token, effect }));
  };
  let seen = await read();
  writeFileSync(join(work, 'view-unchanged'), '');
  for (const label of terms) {
    const ticked = await click(seen, label, 'continue');
    assert.equal(ticked.dispatched, true, JSON.stringify(ticked));
    assert.match(await use('ask_permission', { summary }), /^Nothing to approve/);
    seen = await read();
  }
  rmSync(join(work, 'view-unchanged'));
  assert.deepEqual(seen.elements.filter((row: { role: string }) => row.role === 'AXCheckBox').map((row: { label: string; value: string }) => [row.label, row.value]), terms.map((label) => [label, '1']));
  assert.equal(store.listQuestions(askId).length, 0);
  console.log(`terms_checked=${terms.length} checkbox_cards=0`);
  const pressed = await click(seen, 'Submit invoice', 'payment');
  assert.equal(pressed.reason, 'action_needs_card', JSON.stringify(pressed));
  assert.equal(pressed.dispatched, false);
  assert.equal(await use('ask_permission', { summary }), 'Report received.');
  const staged = new NeoTodoSessionRepository(db).readNudge('first')?.workerQuestion;
  assert.equal(staged?.action?.kind, 'payment');
  assert.equal(staged?.action?.call.tool, 'click');
  assert(staged?.snapshot && 'window' in staged.snapshot);
  assert.deepEqual(staged.snapshot.payment?.amount, ['42.00', '$']);
  const first = await relayCard('first');
  assert.deepEqual(store.listQuestions(askId).map(({ id }) => id), [first]);
  assert.match(await use('ask_permission', { summary }), /^Nothing to approve/);
  console.log('submit_cards=1');

  const front = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req, server) {
    const path = new URL(req.url).pathname;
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
  let sent = terms.length;
  try {
    const shown = ['https://example.org', 'Amount: 42.00 $', 'Payee: example.org', 'Method: visa ending in 4242'];
    for (const [name, todoId, change, refused, kind] of [
      ['other text changes before the press', 'first', 'context', null, 'payment'],
      ['the amount due changes before the press', 'second', 'amount', 'payment_changed', 'payment'],
      ['a field value changes before the press', 'third', 'value', 'stale_revision', 'payment'],
      ['a submission without payment', 'submission', '', null, 'account'],
    ] as const) {
      if (todoId !== 'first') start(todoId);
      page('');
      if (kind === 'account') rmSync(paymentPage);
      const id = todoId === 'first' ? first : await card(todoId, kind);
      page(change);
      const pairing = Bun.spawn([process.execPath, join(import.meta.dir, 'rpc.ts'), 'device.pair.create', JSON.stringify({ kind: 'human', name: 'Synthetic payment browser' })], { env: { ...process.env, VERIFY_PORT: String(app.server.port) }, stdout: 'pipe', stderr: 'inherit' });
      const pair = JSON.parse(await new Response(pairing.stdout).text()).reply;
      const cardText = kind === 'account' ? ['Submission or account change', submission] : shown;
      const fixture = { url: `http://127.0.0.1:${front.port}/neo`, pairBase: `http://127.0.0.1:${app.server.port}`, pairCode: pair.code, askId, id, shown: todoId === 'first' ? [...cardText, summary] : cardText, shot: join(evidence, `payment-card-${todoId}.png`) };
      const browser = Bun.spawn(['node', join(import.meta.dir, 'desktop-payment-card-web.mjs')], { stdin: new Blob([JSON.stringify(fixture)]), stdout: 'inherit', stderr: 'inherit' });
      assert.equal(await browser.exited, 0, 'Browser journey');
      const result = await outcome(id);
      const text = JSON.stringify(result);
      assert.equal(text, JSON.stringify(refused ? { not_done: refused } : { done: 'Desktop host confirmed the action.' }), name);
      console.log(`${name}: ${refused ? 'not sent' : 'sent'} ${text}`);
      if (!refused) sent++;
    }
  } finally { front.stop(true); }
  writeFileSync(paymentPage, '');
  start('open');
  page('');
  const open = await card('open');
  writeFileSync(join(work, 'ui-moved'), '');
  for (let tries = 0; store.getQuestion(open)?.state === 'open'; tries++) {
    assert(tries < 100, 'the open card outlived the amount change');
    await Bun.sleep(200);
  }
  rmSync(join(work, 'ui-moved'));
  console.log(`the amount due changes while the card is open: card ${store.getQuestion(open)?.state}`);
  console.log(`sent=${sent}`);
} finally {
  await app.cleanup();
}
process.exit(0);
