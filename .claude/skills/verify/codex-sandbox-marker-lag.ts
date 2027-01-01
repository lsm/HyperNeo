import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { WebSocketServer } from 'ws';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { Result, WorkDelivery } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { prepareWorkerSandbox } from '../../../packages/daemon/src/lib/drivers/worker-sandbox.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { observeSlowFile } from './slow-file.ts';

const [mode, marker, runText] = process.argv.slice(-3);
const run = resolve(runText);
assert(mode === 'always' || mode === 'off');
assert(marker === 'marked' || marker === 'unmarked');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
assert(!existsSync(join(run, 'data')));
process.chdir(run);
const home = join(run, 'home/.codex');
const worker = join(run, 'worker');
const evidence = join(run, 'evidence');
for (const dir of [join(home, 'app-server-control'), worker, evidence]) mkdirSync(dir, { recursive: true });
for (const [command, status] of [['gh', 1], ['ps', 0], ['open', 19], ['codex', 19]] as const)
  writeFileSync(join(run, 'bin', command), `#!/bin/sh\nexit ${status}\n`, { mode: 0o700 });
const git = spawnSync('git', ['init', '-q', '--initial-branch=dev'], { cwd: worker });
assert.equal(git.status, 0, git.stderr.toString());
if (marker === 'marked') await prepareWorkerSandbox(worker);
const markerFile = join(worker, '.git/hyperneo-worker-sandbox');
assert.equal(existsSync(markerFile), marker === 'marked');
const threadId = 'synthetic';
const rollout = join(run, 'rollout.jsonl');
writeFileSync(rollout, JSON.stringify({
  timestamp: new Date().toISOString(),
  type: 'event_msg',
  payload: {
    type: 'thread_settings_applied',
    thread_settings: {
      approval_policy: 'on-request',
      approvals_reviewer: 'auto_review',
      permission_profile: {
        type: 'restricted',
        network: 'enabled',
        file_system: { entries: [{ access: 'write', path: { path: worker } }] },
      },
    },
  },
}) + '\n');
const db = new Database(join(home, 'state_5.sqlite'));
db.exec(`CREATE TABLE threads (id TEXT, name TEXT, title TEXT, first_user_message TEXT, cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT, approval_mode TEXT);
CREATE TABLE projects (id TEXT, name TEXT);
CREATE TABLE project_roots (project_id TEXT, path TEXT);`);
db.prepare("INSERT INTO threads VALUES (?, 'Synthetic', '', '', ?, 'desktop', 0, ?, ?, 'on-request')").run(threadId, worker, Date.now(), rollout);
db.close();

const calls: { method: string; params: Record<string, unknown> }[] = [];
const http = createServer();
const server = new WebSocketServer({ server: http });
server.on('connection', (socket) => socket.on('message', (bytes) => {
  const { id, method, params } = JSON.parse(String(bytes));
  if (id === undefined) return;
  calls.push({ method, params });
  const results: Record<string, unknown> = {
    initialize: {},
    'permissionProfile/list': { data: [{ id: 'hyperneo-worker', allowed: true }] },
    'thread/loaded/list': { data: [threadId], nextCursor: null },
    'thread/settings/update': {},
    'thread/turns/list': { data: [{ id: 'active', status: 'inProgress' }] },
    'thread/queue/add': { queuedSubmission: { id: 'synthetic-queue' } },
  };
  const result = results[method];
  socket.send(JSON.stringify(result === undefined ?
    { id, error: { code: -32601, message: 'Unexpected fixture request' } } : { id, result }));
}));
await new Promise<void>((done) => http.listen(join(home, 'app-server-control/app-server-control.sock'), done));
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let transport: WebSocketClientTransport | undefined;
const hub = new MessageHub({ defaultSessionId: 'global' });
try {
  app = await createDaemonApp({
    config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    verbose: false,
  });
  assert(app.server.port > 0 && app.server.port !== 8399);
  await app.jobProcessor.stop();
  transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
    createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
  });
  hub.registerTransport(transport);
  await transport.initialize();
  await hub.request('settings.global.update', { updates: { workerSandbox: mode } });
  await observeSlowFile(run, markerFile, 'access', async () => {
    const result = await hub.request<Result<WorkDelivery>>('operation.invoke', {
      name: 'work.send',
      input: { ref: { adapter: 'codex-desktop', id: threadId }, message: 'Synthetic follow-up', mode: 'queue' },
    });
    const updates = calls.filter(({ method }) => method === 'thread/settings/update').map(({ params }) => params);
    const queued = calls.filter(({ method }) => method === 'thread/queue/add').length;
    writeFileSync(join(evidence, 'outcome.json'), JSON.stringify({ mode, marker, result, updates, queued }).replaceAll(run, '<run>'));
    assert(result.ok && !result.value.delivered && result.value.queuedSubmissionId === 'synthetic-queue', JSON.stringify(result));
    assert.equal(queued, 1);
    assert.equal(updates.length, 1);
    const expected = marker === 'unmarked'
      ? { threadId, approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandboxPolicy: {
          type: 'workspaceWrite', writableRoots: [worker], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false,
        } }
      : mode === 'always'
        ? { threadId, permissions: 'hyperneo-worker' }
        : { threadId, sandboxPolicy: { type: 'dangerFullAccess' } };
    assert.deepEqual(updates[0], expected);
    assert.equal(existsSync(join(worker, '.codex/config.toml')), mode === 'always' && marker === 'marked');
  });
} finally {
  await transport?.close();
  hub.cleanup();
  await app?.cleanup();
  for (const socket of server.clients) socket.terminate();
  await new Promise<void>((done) => server.close(() => done()));
  await new Promise<void>((done) => http.close(() => done()));
}
console.log('PASS: Codex queued one follow-up under the expected settings.');
