import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { Result, WorkStarted } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = process.argv.at(-1)!;
const home = join(run, 'home');
const missingApp = process.argv.includes('--missing-app');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, home);
const desktop = 'antigravity-desktop';
const root = join(home, '.gemini', 'antigravity');
const token = 'synthetic-csrf-token-0123456789';
const created = 'desktop-started';
const folder = join(home, 'work');
mkdirSync(folder, { recursive: true });
if (!missingApp) mkdirSync(join(home, 'Applications/Antigravity.app'), { recursive: true });
const calls: { method: string; body: Record<string, unknown> }[] = [];
const annotations: Record<string, Record<string, unknown>> = {};
const steps: Record<string, unknown>[] = [];
mkdirSync(join(root, 'daemon'), { recursive: true });
const catalogPath = join(root, 'conversation_summaries.db');
const catalog = new Database(catalogPath);
catalog.exec(`CREATE TABLE conversation_summaries (
  conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL, source TEXT NOT NULL,
  app_data_dir TEXT NOT NULL, workspace_uris TEXT NOT NULL,
  last_modified_time DATETIME NOT NULL, parent_conversation_id TEXT NOT NULL, nesting_depth INTEGER NOT NULL)`);
catalog.close();
const fakeApp = createServer(async (request, response) => {
  let text = '';
  for await (const chunk of request) text += chunk;
  const body = JSON.parse(text);
  const method = request.url!.split('/').at(-1)!;
  calls.push({ method, body });
  if (request.headers['x-codeium-csrf-token'] !== token) return void response.writeHead(401).end('{}');
  let reply: unknown = {};
  if (method === 'GetCascadeModelConfigData') reply = { defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_SYNTHETIC_DEFAULT' } } };
  else if (method === 'StartCascade') {
    if (!body.source) return void response.writeHead(400).end('{"code":"invalid_argument"}');
    annotations[created] = {};
    const db = new Database(catalogPath);
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(created, '', '', 'antigravity', JSON.stringify(body.workspaceUris), '2026-06-02 12:00:00+00:00', '', 0);
    db.close();
    reply = { cascadeId: created };
  } else if (method === 'UpdateConversationAnnotations') {
    if (!annotations[body.cascadeId]) return void response.writeHead(404).end('{"code":"not_found"}');
    Object.assign(annotations[body.cascadeId], body.annotations);
  } else if (method === 'SendUserCascadeMessage') {
    steps.push({ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { userResponse: body.items[0].text, clientMessageId: body.clientMessageId } });
  } else if (method === 'GetCascadeTrajectorySteps') reply = { steps };
  else if (method === 'GetAllCascadeTrajectories')
    reply = { trajectorySummaries: Object.fromEntries(Object.entries(annotations).map(([id, value]) => [id, { status: 'CASCADE_RUN_STATUS_IDLE', annotations: value }])) };
  response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
});
await new Promise<void>((resolve) => fakeApp.listen(0, '127.0.0.1', resolve));
const { port } = fakeApp.address() as AddressInfo;
const advertisement = join(root, 'daemon', `hub_${port}.json`);
const staged = join(home, 'fake-app-advertisement');
const launches = join(home, 'fake-app-launches');
writeFileSync(staged, JSON.stringify({ pid: process.pid, httpPort: port, csrfToken: token }), { mode: 0o600 });
writeFileSync(join(run, 'bin/open'), `#!/bin/sh
[ "$*" = "-g -b com.google.antigravity" ] || exit 1
printf 'opened\n' >> "$HOME/fake-app-launches"
cp -p "$HOME/fake-app-advertisement" "$HOME/.gemini/antigravity/daemon/hub_${port}.json"
`, { mode: 0o700 });

const app = await createDaemonApp({
  config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true, disableGoalProcessing: true },
  verbose: false,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
let closed = Promise.resolve();
const socket = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket(url) {
    const connection = createLocalSocket(url);
    closed = new Promise<void>((resolve) => connection.addEventListener('close', () => resolve(), { once: true }));
    return connection;
  },
});
hub.registerTransport(socket);
const rpc = <T>(name: string, input: object) => hub.request<T>('operation.invoke', { name, input });
const capabilities = async () => {
  const result = await rpc<Result<{ id: string; capabilities: string[] }[]>>('work.adapters', {});
  assert(result.ok);
  return result.value.find(({ id }) => id === desktop)?.capabilities;
};
const start = () =>
  rpc<Result<WorkStarted>>('work.start', {
    adapter: desktop, title: 'Proof conversation', message: 'hello from the proof',
    place: { machine: hostname(), folder, name: 'work' },
  });
async function verify() {
  const closedApp = await capabilities();
  if (missingApp) {
    assert.deepEqual(closedApp, ['find']);
    const result = await start();
    assert(!result.ok && result.reason === 'unsupported' && /control interface/.test(result.detail), JSON.stringify(result));
    assert.equal(existsSync(launches), false);
    assert.equal(calls.length, 0);
    console.log('PASS: discovery only, one unsupported start, zero app launches and zero app calls.');
    return;
  }
  const started = await start();
  assert(started.ok, JSON.stringify(started));
  assert.equal(readFileSync(launches, 'utf8'), 'opened\n');
  const openApp = await capabilities();
  assert.deepEqual(closedApp, openApp);
  assert.deepEqual(openApp, ['find', 'start', 'rename', 'send', 'stop', 'status', 'turns', 'archive']);
  const ref = started.value.ref;
  assert.deepEqual(ref, { adapter: desktop, id: created });
  assert.equal(started.value.place.folder, realpathSync(folder));
  const begun = calls.find((call) => call.method === 'StartCascade')!;
  assert.deepEqual(begun.body.workspaceUris, [pathToFileURL(realpathSync(folder)).href]);
  const first = calls.find((call) => call.method === 'SendUserCascadeMessage')!;
  assert.deepEqual(first.body.cascadeConfig, { plannerConfig: { conversational: {}, requestedModel: { model: 'MODEL_SYNTHETIC_DEFAULT' } } });
  assert.equal(annotations[created].title, 'Proof conversation');
  assert.equal(steps.length, 1);
  assert.equal(started.value.receipt?.inputId, (steps[0].userInput as { clientMessageId: string }).clientMessageId);
  const renamed = await rpc<Result<{ renamed: boolean; title: string }>>('work.rename', { ref, title: 'Renamed proof' });
  assert(renamed.ok && renamed.value.title === 'Renamed proof', JSON.stringify(renamed));
  assert.equal(annotations[created].title, 'Renamed proof');
  rmSync(advertisement);
  const [coldRead, coldSend] = await Promise.all([
    rpc<Result<unknown>>('work.read', { sessionId: ref.id }),
    rpc<Result<unknown>>('work.send', { ref, message: 'hello after a cold start' }),
  ]);
  assert(coldRead.ok && JSON.stringify(coldRead).includes('hello from the proof'), JSON.stringify(coldRead));
  assert(coldSend.ok, JSON.stringify(coldSend));
  assert.equal(steps.length, 2);
  assert.equal(readFileSync(launches, 'utf8'), 'opened\nopened\n');
  rmSync(advertisement);
  const archived = await rpc<Result<{ archived: boolean }>>('neo.session.archive', { ref });
  assert(archived.ok && archived.value.archived, JSON.stringify(archived));
  assert.equal(annotations[created].archived, true);
  assert.equal(readFileSync(launches, 'utf8'), 'opened\nopened\nopened\n');
  const listed = async (includeClosed: boolean) => {
    const result = await rpc<{ places: { work: { ref: { id: string }; archived?: boolean }[] }[] }>('work.find', { adapters: [desktop], localOnly: true, includeClosed });
    return result.places.flatMap((place) => place.work).filter((work) => work.ref.id === created);
  };
  const openAfterArchive = await listed(false);
  const closedAfterArchive = await listed(true);
  assert.deepEqual(openAfterArchive, []);
  assert.equal(closedAfterArchive[0]?.archived, true);
  const sendAfterArchive = await rpc<Result<unknown>>('work.send', { ref, message: 'after archive' });
  assert(!sendAfterArchive.ok && sendAfterArchive.reason === 'not_open', JSON.stringify(sendAfterArchive));
  assert.equal(steps.length, 2);
  const unknown = await rpc<Result<unknown>>('work.rename', { ref: { adapter: desktop, id: 'no-such-conversation' }, title: 'x' });
  assert(!unknown.ok && unknown.reason === 'not_found', JSON.stringify(unknown));
  rmSync(advertisement);
  assert.deepEqual(await capabilities(), openApp);
  assert.equal(readFileSync(launches, 'utf8'), 'opened\nopened\nopened\n');
  const proof = {
    passed: true,
    closedApp,
    launches: readFileSync(launches, 'utf8').trim().split('\n').length,
    openApp,
    started: { id: ref.id, title: started.value.title, delivered: started.value.delivery?.delivered },
    renamed: renamed.value.title,
    coldReadAndSend: { read: coldRead.ok, sent: coldSend.ok },
    archived: archived.value.archived,
    afterArchive: { open: openAfterArchive.length, closed: closedAfterArchive.length, send: sendAfterArchive.ok ? null : sendAfterArchive.reason },
    unknownRename: unknown.ok ? null : unknown.reason,
    rpcOrder: calls.map((call) => call.method),
  };
  mkdirSync(join(run, 'evidence'), { recursive: true });
  writeFileSync(join(run, 'evidence', 'antigravity-desktop-manage.json'), JSON.stringify(proof, null, 2));
  console.log(JSON.stringify(proof));
}
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  await socket.connect();
  await verify();
} finally {
  await socket.close();
  await closed;
  hub.cleanup();
  await app.cleanup();
  await new Promise<void>((resolve) => fakeApp.close(() => resolve()));
}
