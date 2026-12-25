import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { SessionEventSubscriptionRepository } from '../../../packages/daemon/src/storage/repositories/session-event-subscription-repository.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
for (const name of ['workspace', 'evidence', 'bin', 'data'])
  mkdirSync(join(run, name), { recursive: true });
const dbPath = join(run, 'data/daemon.db');
const requestLog = join(run, 'evidence/requests.jsonl');
writeFileSync(
  join(run, 'bin/gh'),
  `#!${process.execPath}
const args=process.argv.slice(2);if(args[0]!=='api')process.exit(2);
const path=args.find(a=>a.startsWith('/'));if(!path)process.exit(2);
require('node:fs').appendFileSync(${JSON.stringify(requestLog)},JSON.stringify(path)+'\\n');
if(args.includes('--include'))process.stdout.write('HTTP/2.0 200 OK\\r\\nContent-Type: application/json\\r\\nX-RateLimit-Remaining: 4900\\r\\nX-RateLimit-Limit: 5000\\r\\n\\r\\n');
process.stdout.write(JSON.stringify(path==='/user'?{login:'synthetic-self'}:[]));
`,
  { mode: 0o700 }
);

async function daemon<T>(space: 'on' | 'off', use: (hub: MessageHub, port: number) => Promise<T>): Promise<T> {
  const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const { port } = probe;
  probe.stop(true);
  assert.notEqual(port, 8399);
  writeFileSync(requestLog, '');
  let log = '';
  const child = spawn(
    process.execPath,
    [resolve('packages/daemon/main.ts')],
    {
      env: {
        HOME: join(run, 'home'),
        TMPDIR: join(run, 'tmp'),
        PATH: `${join(run, 'bin')}:/usr/bin:/bin`,
        NODE_ENV: 'test',
        HYPERNEO_DATA_DIR: join(run, 'data'),
        HYPERNEO_WORKSPACE_PATH: join(run, 'workspace'),
        HYPERNEO_SPACE: space,
        HYPERNEO_PORT: String(port),
        HYPERNEO_HOST: '127.0.0.1',
        DB_PATH: dbPath,
        LOG_LEVEL: 'warn',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  const done = new Promise<number | null>((settle) => child.once('close', settle));
  child.stdout.on('data', (data) => (log += data));
  child.stderr.on('data', (data) => (log += data));
  let transport: WebSocketClientTransport | null = null;
  try {
    const end = Date.now() + 30_000;
    while (!(await fetch(`http://127.0.0.1:${port}/hello`).then(() => true, () => false))) {
      assert(child.exitCode === null && Date.now() < end, `daemon did not start: ${log.slice(-1500)}`);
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
    return await use(hub, port);
  } finally {
    await transport?.close();
    child.kill('SIGTERM');
    const code = await done;
    writeFileSync(join(run, `evidence/daemon-${space}.log`), log);
    assert.equal(code, 0, log.slice(-1500));
    assert.doesNotMatch(log, /no such table/);
  }
}

const watch = (hub: MessageHub, spaceId: string, repo: string) =>
  hub.request('space.github.watchRepo', {
    spaceId,
    owner: 'synthetic',
    repo,
    webhookEnabled: true,
    webhookSecret: 'synthetic-secret',
    pollingEnabled: true,
  });
const polledRepos = () => {
  const paths = readFileSync(requestLog, 'utf8');
  return {
    sessionRepo: paths.includes('/repos/synthetic/session-repo/pulls'),
    spaceRepo: paths.includes('/repos/synthetic/space-repo/pulls'),
  };
};
const poll = async (hub: MessageHub) => {
  await hub.request('space.github.pollOnce', {});
  return polledRepos();
};
const pollOnTimer = async (hub: MessageHub) => {
  const interval = (githubPollingInterval: number) =>
    hub.request('settings.global.update', { updates: { githubPollingInterval } });
  await interval(1);
  const cycles = () =>
    readFileSync(requestLog, 'utf8').split('\n').filter((line) => line.includes('/session-repo/pulls?')).length;
  const end = Date.now() + 30_000;
  while (cycles() < 4) {
    assert(Date.now() < end, `the timer polled ${cycles()} times`);
    await Bun.sleep(100);
  }
  await interval(120);
  return polledRepos();
};

const REQUESTS = [
  'autoConfigureWebhook', 'checkWebhook', 'clearToken', 'disable', 'enable', 'getTokenStatus', 'health',
  'listConfig', 'listWatchedRepos', 'pollOnce', 'setFilterCurrentUser', 'setPollingEnabled', 'setToken',
  'unwatchRepo', 'watchRepo',
];
const missingRequests = async (hub: MessageHub) => {
  const missing: string[] = [];
  for (const name of REQUESTS) {
    const error = await hub.request(`space.github.${name}`, {}).then(() => '', String);
    if (/No handler/.test(error)) missing.push(name);
  }
  return missing;
};
const deliver = async (port: number, path: string) => {
  const body = JSON.stringify({
    action: 'opened',
    number: 7,
    pull_request: {
      number: 7, title: 'Synthetic', state: 'open', html_url: 'https://github.com/synthetic/space-repo/pull/7',
      user: { login: 'reviewer', type: 'User' }, head: { sha: 'a'.repeat(40), ref: 'topic' }, base: { ref: 'dev' },
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    },
    repository: { name: 'space-repo', full_name: 'synthetic/space-repo', owner: { login: 'synthetic' } },
    sender: { login: 'reviewer', type: 'User' },
  });
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: {
      'X-Hub-Signature-256': `sha256=${createHmac('sha256', 'synthetic-secret').update(body).digest('hex')}`,
      'X-GitHub-Event': 'pull_request',
      'X-GitHub-Delivery': crypto.randomUUID(),
    },
    body,
  });
  return { status: response.status, body: await response.text() };
};
const spaceRow = () => {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare('SELECT * FROM space_github_watched_repos').all();
  } finally {
    db.close();
  }
};

const subscribe = (sessionId: string) => {
  const db = new Database(dbPath);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    new SessionEventSubscriptionRepository(db).upsert({
      sessionId,
      topic: 'github/synthetic/session-repo/pull_request/*',
    });
  } finally {
    db.close();
  }
};

const evidence: Record<string, unknown> = {};
try {
  const { spaceId, polled } = await daemon('on', async (hub, port) => {
    const space = await hub.request<{ id: string }>('space.create', {
      name: 'Synthetic',
      workspacePath: join(run, 'workspace'),
    });
    const { sessionId } = await hub.request<{ sessionId: string }>('session.create', {
      workspacePath: join(run, 'workspace'),
      config: { provider: 'anthropic', model: 'sonnet', thinkingLevel: 'off', queryMode: 'manual' },
    });
    subscribe(sessionId);
    await watch(hub, space.id, 'space-repo');
    const polled = await poll(hub);
    evidence.webhookOn = await deliver(port, '/webhook/github/space');
    evidence.missingOn = await missingRequests(hub);
    return { spaceId: space.id, polled };
  });
  evidence.spaceOn = polled;
  assert.deepEqual(polled, { sessionRepo: true, spaceRepo: true });
  assert.equal((evidence.webhookOn as { status: number }).status, 200);
  assert.deepEqual(evidence.missingOn, []);

  const before = spaceRow();
  assert.equal(before.length, 1);
  evidence.spaceOff = await daemon('off', async (hub, port) => {
    evidence.refusedWatch = await watch(hub, spaceId, 'other').then(() => null, String);
    evidence.missingOff = await missingRequests(hub);
    evidence.webhookOff = await deliver(port, '/webhook/github/space');
    evidence.unknownPath = await deliver(port, '/webhook/github/unknown');
    return pollOnTimer(hub);
  });
  evidence.spaceRowUnchanged = JSON.stringify(spaceRow()) === JSON.stringify(before);
  assert.deepEqual(evidence.spaceOff, { sessionRepo: true, spaceRepo: false });
  assert.match(String(evidence.refusedWatch), /No handler for method/);
  assert.deepEqual(evidence.missingOff, REQUESTS);
  assert.equal((evidence.webhookOff as { status: number }).status, 401);
  assert.equal((evidence.unknownPath as { status: number }).status, 404);
  assert.equal(evidence.spaceRowUnchanged, true);

  evidence.spaceBackOn = await daemon('on', poll);
  assert.deepEqual(evidence.spaceBackOn, { sessionRepo: true, spaceRepo: true });
  evidence.pass = true;
} finally {
  writeFileSync(
    join(run, 'evidence/github-extension-tables.json'),
    JSON.stringify(evidence, null, 2)
  );
}
