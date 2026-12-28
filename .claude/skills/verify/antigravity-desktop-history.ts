import { observeSlowFile } from './slow-file.ts';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { Result } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { remoteDaemons } from '../../../packages/daemon/src/lib/remote-daemons/registry.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const [mode, run] = process.argv.length === 4 ? process.argv.slice(2) : ['', process.argv.at(-1)!];
const home = join(run, 'home');
assert.equal(process.env.NODE_ENV, 'test');
writeFileSync(join(run, 'bin/open'), '#!/bin/sh\necho launch >> "$HOME/app-launches"\nexit 1\n', { mode: 0o700 });
assert.equal(process.env.HOME, home);
const launchable = process.platform === 'darwin' && mode !== 'late-archive';
if (launchable) mkdirSync(join(home, 'Applications/Antigravity.app'), { recursive: true });
const root = join(home, '.gemini', 'antigravity');
const token = 'synthetic-csrf-token-0123456789';
const calls: { method: string; token: unknown }[] = [];
let archived = false;
const done = 'CORTEX_STEP_STATUS_DONE';
const at = (second: number) => ({ createdAt: `2026-11-28T10:00:0${second}.123456Z` });
const steps: Record<string, unknown>[] = [
  { type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE', status: done, systemMessage: { message: 'hidden' } },
  { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: done, userInput: { userResponse: 'Name a lighthouse.', clientMessageId: 'input-1' }, metadata: at(1) },
  { type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: done },
  { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: done, plannerResponse: { response: 'Fastnet, https://example.test/fastnet' }, metadata: at(2) },
  { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: done, userInput: { userResponse: 'Another one.' }, metadata: at(3) },
  { type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE', status: done },
  { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: done, plannerResponse: { response: 'Hook Head.' }, metadata: at(4) },
];
const fakeApp = createServer(async (request, response) => {
  let text = '';
  for await (const chunk of request) text += chunk;
  const body = JSON.parse(text);
  const method = request.url!.split('/').at(-1)!;
  calls.push({ method, token: request.headers['x-codeium-csrf-token'] });
  if (request.headers['x-codeium-csrf-token'] !== token) return void response.writeHead(401).end('{}');
  if (method === 'UpdateConversationAnnotations') {
    assert.equal(body.cascadeId, 'desktop-proof');
    archived = body.annotations.archived;
  }
  response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(method === 'GetCascadeTrajectorySteps' ? { steps: steps.slice(body.stepOffset ?? 0) } : method === 'GetAllCascadeTrajectories' ? { trajectorySummaries: { 'desktop-proof': { status: 'CASCADE_RUN_STATUS_IDLE', annotations: { archived } } } } : {}));
});
await new Promise<void>((resolve) => fakeApp.listen(0, '127.0.0.1', resolve));
const { port } = fakeApp.address() as AddressInfo;
mkdirSync(join(root, 'daemon'), { recursive: true });
const catalog = new Database(join(root, 'conversation_summaries.db'));
catalog.exec(`CREATE TABLE conversation_summaries (
  conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL, source TEXT NOT NULL,
  app_data_dir TEXT NOT NULL, workspace_uris TEXT NOT NULL,
  last_modified_time DATETIME NOT NULL, parent_conversation_id TEXT NOT NULL, nesting_depth INTEGER NOT NULL)`);
catalog.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  .run('desktop-proof', 'Desktop fixture', '', 'antigravity', '', '2026-06-02 12:00:00+00:00', '', 0);
catalog.close();
const advertisement = join(root, 'daemon', `hub_${port}.json`);
const advertise = () => {
  writeFileSync(advertisement, JSON.stringify({ pid: process.pid, httpPort: port, lsVersion: '2.35.2', csrfToken: token }));
  chmodSync(advertisement, 0o600);
};
if (mode !== 'late-archive') advertise();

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
type Page = { turns: { messageId: string; role: string; text: string }[]; availability: string; nextCursor?: object };
const read = (input: object) => hub.request<Result<Page>>('operation.invoke', { name: 'work.read', input });
const brief = (result: Result<Page>) =>
  result.ok ? { availability: result.value.availability, turns: result.value.turns.map(({ messageId, role, text }) => ({ messageId, role, text })) } : result;
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  await socket.connect();
  if (mode === 'late-archive') {
    advertise();
    const ref = { adapter: 'antigravity-desktop', id: 'desktop-proof' };
    const result = await hub.request<Result<{ archived: boolean }>>('operation.invoke', {
      name: 'neo.session.archive', input: { ref },
    });
    assert.deepEqual(result, { ok: true, value: { archived: true } });
    assert.equal(calls.filter(({ method }) => method === 'UpdateConversationAnnotations').length, 1);
    console.log('PASS Antigravity Desktop archive after late advertisement: 1 RPC, 1 archive request');
    archived = false;
  }
  const readLatest = () => read({ sessionId: 'desktop-proof' });
  const latest = mode === 'slow-channel'
    ? await observeSlowFile(run, advertisement, 'open', readLatest)
    : await readLatest();
  assert(latest.ok, JSON.stringify(latest));
  assert.deepEqual(brief(latest), {
    availability: 'complete',
    turns: [
      { messageId: 'agd:1', role: 'user', text: 'Name a lighthouse.' },
      { messageId: 'agd:2', role: 'assistant', text: 'Fastnet, https://example.test/fastnet' },
      { messageId: 'agd:3', role: 'user', text: 'Another one.' },
      { messageId: 'agd:4', role: 'assistant', text: 'Hook Head.' },
    ],
  });
  assert(calls.every((call) => call.token === token));
  const around = await read({ sessionId: 'desktop-proof', around: 'agd:3', before: 1, after: 0 });
  assert(around.ok && around.value.availability === 'incomplete', JSON.stringify(around));
  assert.deepEqual(around.value.turns.map((turn) => turn.text), ['Fastnet, https://example.test/fastnet', 'Another one.']);
  const older = await read({ sessionId: 'desktop-proof', cursor: around.value.nextCursor });
  assert.deepEqual(brief(older), { availability: 'complete', turns: [{ messageId: 'agd:1', role: 'user', text: 'Name a lighthouse.' }] });
  const ref = { adapter: 'antigravity-desktop', id: 'desktop-proof' };
  type Turns = { turns: { id: string; ended: string; inputs: string[]; finalUrls: string[]; cursor: string }[] };
  const turns = await hub.request<Result<Turns>>('operation.invoke', { name: 'work.turns', input: { ref } });
  assert(turns.ok, JSON.stringify(turns));
  assert.deepEqual(turns.value.turns.map(({ id, ended, inputs, finalUrls }) => ({ id, ended, inputs, finalUrls })), [
    { id: 'step-1', ended: 'done', inputs: ['input-1'], finalUrls: ['https://example.test/fastnet'] },
    { id: 'step-4', ended: 'done', inputs: ['step-4'], finalUrls: [] },
  ]);
  const later = await hub.request<Result<Turns>>('operation.invoke', { name: 'work.turns', input: { ref, cursor: turns.value.turns[0].cursor } });
  assert(later.ok && later.value.turns.map((turn) => turn.id).join() === 'step-4', JSON.stringify(later));
  type Detail = { status: string; lastReply?: string; inputEvidence?: { state: string; replyReport?: string } };
  const status = (receipt: object) => hub.request<Result<Detail>>('operation.invoke', { name: 'work.status', input: { ref, receipt } });
  const observed = await status({ executionId: 'desktop-proof', inputId: 'input-1' });
  assert(observed.ok, JSON.stringify(observed));
  assert.equal(observed.value.status, 'done');
  assert.equal(observed.value.lastReply, 'Hook Head.');
  assert.equal(observed.value.inputEvidence?.state, 'observed');
  assert.equal(observed.value.inputEvidence?.replyReport, 'Fastnet, https://example.test/fastnet');
  const pending = await status({ executionId: 'desktop-proof', inputId: 'not-yet' });
  assert(pending.ok && pending.value.inputEvidence?.state === 'pending', JSON.stringify(pending));
  const before = calls.length;
  const foreign = await read({ sessionId: 'no-such-conversation' });
  assert(!foreign.ok && foreign.reason === 'not_found', JSON.stringify(foreign));
  assert.equal(calls.length, before);
  rmSync(advertisement);
  const closedApp = await read({ sessionId: 'desktop-proof' });
  assert.deepEqual(brief(closedApp), { availability: 'reply_unavailable', turns: [] });
  const closedStatus = await status({ executionId: 'desktop-proof', inputId: 'input-1' });
  assert(!closedStatus.ok && closedStatus.reason === (launchable ? 'unreachable' : 'unsupported'), JSON.stringify(closedStatus));
  advertise();
  const restored = await read({ sessionId: 'desktop-proof' });
  assert.deepEqual(brief(restored), brief(latest));
  const launches = launchable
    ? readFileSync(join(home, 'app-launches'), 'utf8').trim().split('\n').length
    : 0;
  const deadlines: (number | undefined)[] = [];
  const invokeRemote = remoteDaemons.invoke;
  remoteDaemons.invoke = async (daemon, operation, input, options) => {
    assert.equal(daemon, 'fixture-owner');
    assert.equal(operation, 'work.read');
    deadlines.push(options?.timeoutMs);
    return { ok: true, value: { sessionId: (input as { sessionId: string }).sessionId, turns: [] } };
  };
  try {
    assert((await read({ daemon: 'fixture-owner', sessionId: 'ordinary-work' })).ok);
    assert((await read({ daemon: 'fixture-owner', sessionId: 'desktop-proof', adapter: 'antigravity-desktop' })).ok);
  } finally {
    remoteDaemons.invoke = invokeRemote;
  }
  assert.deepEqual({ deadlines, launches }, {
    deadlines: [undefined, 60_000],
    launches: launchable ? 1 : 0,
  });
  const proof = {
    passed: true,
    latest: brief(latest),
    around: brief(around),
    older: brief(older),
    turns: turns.value.turns,
    laterTurns: later.value.turns.map((turn) => turn.id),
    observed: observed.value.inputEvidence,
    status: observed.value.status,
    pending: pending.ok ? pending.value.inputEvidence : pending,
    closedStatus: closedStatus.ok ? null : closedStatus.reason,
    foreign: foreign.ok ? null : foreign.reason,
    closedApp: brief(closedApp),
    appCalls: calls.length,
    launches,
    deadlines: deadlines.map((deadline) => deadline ?? 'default'),
  };
  mkdirSync(join(run, 'evidence'), { recursive: true });
  writeFileSync(join(run, 'evidence', 'antigravity-desktop-history.json'), JSON.stringify(proof, null, 2));
  console.log(JSON.stringify(proof));
} finally {
  await socket.close();
  await closed;
  hub.cleanup();
  await app.cleanup();
  await new Promise<void>((resolve) => fakeApp.close(() => resolve()));
}
