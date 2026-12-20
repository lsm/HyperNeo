process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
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
const before = process.argv.includes('--before');
const dist = resolve(process.argv.find((arg) => arg.startsWith('--dist='))?.slice(7) ?? 'packages/web/dist');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY'])
  assert(!process.env[name]);
assert(existsSync(join(dist, 'neo/index.html')), 'Build web before this journey');
mkdirSync(join(run, 'data'), { recursive: true });
mkdirSync(join(run, 'evidence'), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });

const neo = `neo:${crypto.randomUUID()}`;
const worker = 'fixture-worker';
const askId = 'fixture-ask';
const chrome = 'com.google.Chrome';
const site = 'https://pay.example';
const phase = before ? 'before' : 'after';
const results: Record<string, unknown> = { phase };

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
const neoCall = (name: string, input: unknown) =>
  invokeOperation(app.sessionManager.getOperationRegistry(), name, input, { source: 'mcp', sessionId: neo, role: 'neo' });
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
  const db = app.db.getDatabase();
  for (const id of [neo, worker])
    db.prepare(`INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?, ?, ?, '2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z', 'active', '{}', '{}')`).run(id, id, run);
  new NeoRepository(db).reserveBinding({ sessionId: neo, projectId: null, kind: 'neo' });
  const store = new NeoAskTodoRepository(db);
  store.openMatter({ id: askId, sessionId: neo, projectId: null, originMessageId: null, title: 'Order printer paper', request: 'Order a box of printer paper', createdAt: 1 });
  const apps = [{ bundleId: chrome, name: 'Google Chrome', seen: 'all', sites: ['https://shop.example'] }];
  db.prepare('UPDATE neo_matters SET desktop_apps = ? WHERE id = ?').run(JSON.stringify(apps), askId);
  const start = (todoId: string) => {
    store.addTodo(todoId, askId, { title: 'Order paper', doneWhen: 'Ordered', instruction: null, check: null, named: null }, 1);
    new NeoTodoSessionRepository(db).bind(todoId, { adapter: 'hyperneo', id: worker }, 2);
    db.prepare("UPDATE neo_todos SET state = 'doing', approved_at = 2, desktop_apps = ? WHERE id = ?").run(JSON.stringify(apps), todoId);
  };
  const title = 'Pay on the card company page';
  const report = (todoId: string, extra: object = {}) =>
    send({ to: neo, kind: 'question', text: 'The card form lives on pay.example.', question: { todoId, title, options: ['Approve', "Don't approve"], language: 'en', ...extra } });
  const chromeSites = () => store.getMatter(askId)?.desktopApps?.find((app) => app.bundleId === chrome)?.sites;
  start('todo');
  if (!before) {
    const refusals = {
      notBrowser: await report('todo', { site: { app: 'com.apple.Notes', site } }),
      listed: await report('todo', { site: { app: chrome, site: 'https://shop.example' } }),
      notOrigin: await report('todo', { site: { app: chrome, site: 'https://pay.example/cart' } }),
      withAction: await report('todo', {
        site: { app: chrome, site },
        action: {
          kind: 'account',
          app: chrome,
          summary: 'Save the change',
          call: {
            tool: 'click',
            args: { pid: 42, window_id: 7, element_token: 's00000005:9', ui_tree_revision: 5 },
          },
        },
      }),
    };
    results.refusals = refusals;
    assert.match(refusals.notBrowser.reason ?? '', /site_needs_browser/, JSON.stringify(refusals.notBrowser));
    assert.match(refusals.listed.reason ?? '', /site_listed/, JSON.stringify(refusals.listed));
    assert.notEqual(refusals.notOrigin.kind, 'accepted', JSON.stringify(refusals.notOrigin));
    assert.match(refusals.withAction.reason ?? '', /^site_with_action:/, JSON.stringify(refusals.withAction));
    assert.equal(store.listQuestions(askId).length, 0);
    console.log('refusals: browser not listed, site already listed, path instead of origin, action plus site; cards=0');
  }
  const reported = await report('todo', before ? {} : { site: { app: chrome, site } });
  results.reported = reported;
  assert.equal(reported.kind, 'accepted', JSON.stringify(reported));
  const held = db.prepare("SELECT payload FROM job_queue WHERE queue = 'mailbox' AND payload LIKE ?").all('%on todo todo%') as { payload: string }[];
  const note = held.map(({ payload }) => payload).join('\n');
  results.neoNote = before ? note.includes('Worker question on todo') : note.includes(`Desktop site request on todo todo: add ${site} to ${chrome}.`) && note.includes("Only the human's button on the card adds the site");
  assert.equal(results.neoNote, true, note);
  const relay = await neoCall('neo.question.ask', { kind: 'relay', todoId: 'todo', text: 'May the worker use pay.example?', options: ['Approve', "Don't approve"] });
  assert(relay.kind === 'completed' && (relay.value as { ok?: boolean }).ok, JSON.stringify(relay));
  const card = (relay.value as { question: { id: string; text: string; cause?: string; subject?: unknown } }).question;
  results.card = { text: card.text, cause: card.cause ?? null, subject: card.subject ?? null };
  const expected = before ? 'May the worker use pay.example?' : `Add a site · Google Chrome\n${site}\n${title}`;
  assert.equal(card.text, expected);
  if (!before) {
    const chat = await neoCall('neo.question.recordReply', { questionId: card.id, messageId: crypto.randomUUID(), answer: 'Approve' });
    results.chatReply = chat;
    assert(chat.kind === 'completed' && (chat.value as { reason?: string }).reason?.startsWith('button_required'), JSON.stringify(chat));
    assert.deepEqual(chromeSites(), ['https://shop.example']);
    console.log('a chat reply is refused: button_required; sites unchanged');
  }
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
    const pair = await rpc('device.pair.create', { kind: 'human', name: 'Synthetic site card browser' });
    assert(pair.ok);
    const fixture = {
      url: `http://127.0.0.1:${front.port}/neo`, pairBase: `http://127.0.0.1:${app.server.port}`, pairCode: pair.code,
      askId, id: card.id, shown: expected.split('\n'), shot: join(run, `evidence/site-card-${phase}.png`),
    };
    const browser = Bun.spawn(['node', join(import.meta.dir, 'desktop-payment-card-web.mjs')], { stdin: new Blob([JSON.stringify(fixture)]), stdout: 'inherit', stderr: 'inherit' });
    assert.equal(await browser.exited, 0, 'Browser journey');
  } finally { front.stop(true); }
  const answered = store.getQuestion(card.id);
  results.answer = { state: answered?.state, answer: answered?.answer, by: answered?.answeredBy };
  assert.equal(answered?.state, 'answered');
  assert.equal(answered?.answeredBy, 'button');
  results.sites = chromeSites();
  assert.deepEqual(results.sites, before ? ['https://shop.example'] : ['https://shop.example', site]);
  console.log(`PASS desktop site card ${phase}: Approve by button, Chrome sites ${JSON.stringify(results.sites)}`);
} finally {
  try {
    await app.cleanup();
  } finally {
    writeFileSync(join(run, `evidence/desktop-site-card-${phase}.json`), JSON.stringify(results, null, 2));
  }
}
process.exit(0);
