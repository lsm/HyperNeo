import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { Result } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = process.argv.at(-1)!;
const home = join(run, 'home');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, home);
const root = join(home, '.gemini', 'antigravity');
const token = 'synthetic-csrf-token-0123456789';
const calls: { method: string; token: unknown }[] = [];
const done = 'CORTEX_STEP_STATUS_DONE';
const steps: Record<string, unknown>[] = [
  { type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE', status: done, systemMessage: { message: 'hidden' } },
  { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: done, userInput: { userResponse: 'Name a lighthouse.' } },
  { type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: done },
  { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: done, plannerResponse: { response: 'Fastnet.' } },
  { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: done, userInput: { userResponse: 'Another one.' } },
  { type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE', status: done },
  { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: done, plannerResponse: { response: 'Hook Head.' } },
];
const fakeApp = createServer(async (request, response) => {
  for await (const _ of request);
  const method = request.url!.split('/').at(-1)!;
  calls.push({ method, token: request.headers['x-codeium-csrf-token'] });
  if (request.headers['x-codeium-csrf-token'] !== token) return void response.writeHead(401).end('{}');
  response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(method === 'GetCascadeTrajectorySteps' ? { steps } : {}));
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
writeFileSync(advertisement, JSON.stringify({ pid: process.pid, httpPort: port, lsVersion: '2.35.2', csrfToken: token }));
chmodSync(advertisement, 0o600);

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
  const latest = await read({ sessionId: 'desktop-proof' });
  assert(latest.ok, JSON.stringify(latest));
  assert.deepEqual(brief(latest), {
    availability: 'complete',
    turns: [
      { messageId: 'agd:1', role: 'user', text: 'Name a lighthouse.' },
      { messageId: 'agd:2', role: 'assistant', text: 'Fastnet.' },
      { messageId: 'agd:3', role: 'user', text: 'Another one.' },
      { messageId: 'agd:4', role: 'assistant', text: 'Hook Head.' },
    ],
  });
  assert(calls.every((call) => call.method === 'GetCascadeTrajectorySteps' && call.token === token));
  const around = await read({ sessionId: 'desktop-proof', around: 'agd:3', before: 1, after: 0 });
  assert(around.ok && around.value.availability === 'incomplete', JSON.stringify(around));
  assert.deepEqual(around.value.turns.map((turn) => turn.text), ['Fastnet.', 'Another one.']);
  const older = await read({ sessionId: 'desktop-proof', cursor: around.value.nextCursor });
  assert.deepEqual(brief(older), { availability: 'complete', turns: [{ messageId: 'agd:1', role: 'user', text: 'Name a lighthouse.' }] });
  const before = calls.length;
  const foreign = await read({ sessionId: 'no-such-conversation' });
  assert(!foreign.ok && foreign.reason === 'not_found', JSON.stringify(foreign));
  assert.equal(calls.length, before);
  rmSync(advertisement);
  const closedApp = await read({ sessionId: 'desktop-proof' });
  assert.deepEqual(brief(closedApp), { availability: 'reply_unavailable', turns: [] });
  const proof = {
    passed: true,
    latest: brief(latest),
    around: brief(around),
    older: brief(older),
    foreign: foreign.ok ? null : foreign.reason,
    closedApp: brief(closedApp),
    appCalls: calls.length,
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
