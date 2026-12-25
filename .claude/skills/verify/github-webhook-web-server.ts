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
  const body = JSON.stringify({
    action: 'opened',
    number: 7,
    repository: { name: 'example', full_name: 'synthetic/example', owner: { login: 'synthetic' } },
    sender: { login: 'someone', type: 'User' },
    pull_request: {
      number: 7,
      title: 'Synthetic pull request',
      state: 'open',
      html_url: 'https://github.com/synthetic/example/pull/7',
      user: { login: 'someone' },
      head: { sha: 'a'.repeat(40), ref: 'topic' },
      base: { ref: 'main' },
      updated_at: new Date().toISOString(),
    },
  });
  const response = await fetch(`${origin}/webhook/github/space`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'pull_request',
      'x-github-delivery': 'synthetic-delivery-1',
      'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
    },
    body,
  });
  const reply = await response.text();
  const reader = new Database(database, { readonly: true });
  const events = reader
    .query('SELECT topic, summary FROM space_external_events WHERE space_id = ?')
    .all(space.id);
  reader.close();
  const evidence = { entry, status: response.status, reply: reply.slice(0, 200), events };
  writeFileSync(join(run, 'evidence/github-webhook-web-server.json'), JSON.stringify(evidence));
  console.log(JSON.stringify(evidence));
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(reply).spaces, 1);
  assert.equal(events.length, 1);
  console.log(`PASS ${entry}`);
} finally {
  await transport?.close();
  child.kill('SIGTERM');
  const killer = setTimeout(() => child.kill('SIGKILL'), 8000);
  await done;
  clearTimeout(killer);
}
