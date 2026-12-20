process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { desktopConsent, type DesktopTodoRow } from '../../../packages/daemon/src/lib/desktop/opt-in.ts';
import { sessionDoorPath } from '../../../packages/daemon/src/lib/messaging/session-door.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';

const run = resolve(process.argv.at(-1)!);
const before = process.argv.includes('--before');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY'])
  assert(!process.env[name]);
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
  store.openMatter({ id: askId, sessionId: neo, projectId: null, originMessageId: null, title: 'Order printer paper', request: 'Use Chrome to order a box of printer paper', createdAt: 1 });
  const own = [{ bundleId: chrome, name: 'Google Chrome', seen: 'all' }];
  store.addTodo('todo', askId, { title: 'Order paper', doneWhen: 'Ordered', instruction: null, check: null, named: null }, 1);
  new NeoTodoSessionRepository(db).bind('todo', { adapter: 'hyperneo', id: worker }, 2);
  db.prepare("UPDATE neo_todos SET state = 'doing', approved_at = 2, desktop_apps = ? WHERE id = ?").run(JSON.stringify(own), 'todo');
  const matterApps = () => store.getMatter(askId)?.desktopApps ?? null;
  assert.equal(matterApps(), null);
  const title = 'Pay on the card company page';
  const reported = await send({ to: neo, kind: 'question', text: 'The card form lives on pay.example.', question: { todoId: 'todo', title, options: ['Approve', "Don't approve"], language: 'en', site: { app: chrome, site } } });
  results.reported = reported;
  if (before) {
    assert.match(reported.reason ?? '', /site_needs_browser/, JSON.stringify(reported));
    console.log('PASS before: a todo-only browser site card is refused with site_needs_browser');
  } else {
    assert.equal(reported.kind, 'accepted', JSON.stringify(reported));
    const relay = await neoCall('neo.question.ask', { kind: 'relay', todoId: 'todo', text: 'May the worker use pay.example?', options: ['Approve', "Don't approve"] });
    assert(relay.kind === 'completed' && (relay.value as { ok?: boolean }).ok, JSON.stringify(relay));
    const card = (relay.value as { question: { id: string; text: string } }).question;
    assert.equal(card.text, `Add a site · Google Chrome\n${site}\n${title}`);
    const answered = await rpc('neo.question.answer', { questionId: card.id, answer: ['Approve'] });
    results.answered = answered;
    assert.equal(store.getQuestion(card.id)?.state, 'answered', JSON.stringify(answered));
    results.matterApps = matterApps();
    assert.deepEqual(results.matterApps, [{ bundleId: chrome, name: 'Google Chrome', sites: [site] }]);
    const row = db.prepare('SELECT t.named, t.desktop_apps AS apps, a.desktop_apps AS askApps FROM neo_todos t JOIN neo_matters a ON a.id = t.matter_id WHERE t.id = ?').get('todo') as DesktopTodoRow;
    assert.equal(desktopConsent({ ...row, worker, id: 'todo', title: 't', active: 1 }), null);
    const other = { ...row, apps: JSON.stringify([{ bundleId: chrome, name: 'Google Chrome' }]) };
    assert.equal(desktopConsent({ ...other, worker, id: 'other', title: 't', active: 1 }), 'desktop_consent_outdated');
    console.log(`PASS site card after: the todo's own Chrome takes the card; matter lists ${JSON.stringify(results.matterApps)}; the todo stays allowed; a todo without its own approval does not`);
  }
} finally {
  try {
    await app.cleanup();
  } finally {
    writeFileSync(join(run, `evidence/desktop-direct-site-${phase}.json`), JSON.stringify(results, null, 2));
  }
}
process.exit(0);
