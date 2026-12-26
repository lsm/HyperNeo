import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
for (const name of ['workspace', 'evidence', 'bin', 'data', 'tmp'])
  mkdirSync(join(run, name), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const { port } = probe;
probe.stop(true);
assert.notEqual(port, 8399);
const origin = `http://127.0.0.1:${port}`;
const entry = process.argv.length > 3 ? process.argv[2] : 'packages/cli/main.ts';
const database = join(run, 'data/daemon.db');
writeFileSync(join(run, 'data/config.json'), JSON.stringify({ server: { port, host: '127.0.0.1' } }));
let log = '';
const child = spawn(
  process.execPath,
  [resolve(entry), '--port', String(port), '--host', '127.0.0.1', '--db-path', database],
  {
    env: {
      HOME: join(run, 'home'),
      TMPDIR: join(run, 'tmp'),
      PATH: `${join(run, 'bin')}:/usr/bin:/bin`,
      NODE_ENV: 'test',
      DB_PATH: database,
      HYPERNEO_DATA_DIR: join(run, 'data'),
      HYPERNEO_WORKSPACE_PATH: join(run, 'workspace'),
      HYPERNEO_SPACE: 'on',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }
);
const done = new Promise((settle) => child.once('close', settle));
child.stdout.on('data', (data) => (log += data));
child.stderr.on('data', (data) => (log += data));

let transport: WebSocketClientTransport | null = null;
try {
  const end = Date.now() + 30_000;
  while (!(await fetch(origin).then(() => true, () => false))) {
    assert(child.exitCode === null && Date.now() < end, `server did not start: ${log.slice(-1500)}`);
    await Bun.sleep(100);
  }
  const hub = new MessageHub({ defaultSessionId: 'global', timeout: 20_000 });
  transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${port}/ws`,
    autoReconnect: false,
    createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
  });
  hub.registerTransport(transport);
  await transport.initialize();
  const space = await hub.request<{ id: string }>('space.create', {
    name: 'Synthetic GitHub',
    workspacePath: join(run, 'workspace'),
  });
  const secret = 'synthetic-webhook-secret';
  await hub.request('space.github.enable', { spaceId: space.id });
  await hub.request('space.github.watchRepo', {
    spaceId: space.id,
    owner: 'synthetic',
    repo: 'example',
    webhookSecret: secret,
    webhookEnabled: true,
    pollingEnabled: false,
  });
  const at = '2026-01-02T03:04:05Z';
  const user = { login: 'someone', type: 'User' };
  const pr = { number: 7, title: 'Synthetic', state: 'open', user, updated_at: at };
  const comment = { id: 101, node_id: 'C_1', body: 'synthetic\n comment', user, updated_at: at };
  const check = {
    id: 5,
    name: 'ci',
    status: 'completed',
    conclusion: 'failure',
    head_sha: 'a'.repeat(40),
    updated_at: at,
    completed_at: at,
    pull_requests: [{ number: 7 }],
  };
  const issue = { number: 7, pull_request: { url: 'synthetic' } };
  const deliveries: [string, Record<string, unknown>][] = [
    ['issue_comment', { action: 'created', issue, comment }],
    ['pull_request_review', { action: 'submitted', pull_request: pr, review: { id: 3, state: 'approved', user, submitted_at: at } }],
    ['pull_request_review_comment', { action: 'created', pull_request: pr, comment }],
    ['pull_request_review_thread', { action: 'resolved', pull_request: pr, thread: { node_id: 'RT_1', comments: [comment] } }],
    ['pull_request', { action: 'opened', pull_request: pr }],
    ['check_run', { action: 'completed', check_run: check }],
    ['check_suite', { action: 'completed', check_suite: check }],
    ['branch_protection_rule', { action: 'edited', rule: { id: 2, name: 'main', updated_at: at } }],
    ['merge_group', { action: 'checks_requested', merge_group: { head_sha: 'a'.repeat(40), head_ref: 'queue/pr-7-abc', head_commit: { timestamp: at } } }],
  ];
  const statuses: number[] = [];
  for (const [index, [type, payload]] of deliveries.entries()) {
    const body = JSON.stringify({
      repository: { name: 'example', full_name: 'synthetic/example', owner: { login: 'synthetic' } },
      sender: user,
      ...payload,
    });
    const response = await fetch(`${origin}/webhook/github/space`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': type,
        'x-github-delivery': `synthetic-delivery-${index}`,
        'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
      },
      body,
    });
    statuses.push(response.status);
  }
  const reader = new Database(database, { readonly: true });
  const rows = reader
    .query('SELECT * FROM space_external_events WHERE space_id = ? ORDER BY rowid')
    .all(space.id) as Record<string, unknown>[];
  reader.close();
  // Row ids and arrival clocks differ between runs; everything else must not.
  const volatile = /^(id|space_id|created_at|updated_at|ingested_at|received_at)$/;
  const events = rows.map((row) =>
    Object.fromEntries(Object.entries(row).filter(([column]) => !volatile.test(column)))
  );
  writeFileSync(
    join(run, 'evidence/github-webhook-event-rows.json'),
    JSON.stringify({ statuses, events }, null, 2)
  );
  assert.deepEqual(statuses, deliveries.map(() => 200));
  assert.equal(events.length, deliveries.length);
  console.log(`PASS ${events.length} events`);
} finally {
  await transport?.close();
  child.kill('SIGTERM');
  const killer = setTimeout(() => child.kill('SIGKILL'), 8000);
  await done;
  clearTimeout(killer);
}
