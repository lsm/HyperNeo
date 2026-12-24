import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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

async function daemon<T>(space: 'on' | 'off', use: (hub: MessageHub) => Promise<T>): Promise<T> {
  const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const { port } = probe;
  probe.stop(true);
  assert.notEqual(port, 8399);
  writeFileSync(requestLog, '');
  let log = '';
  const child = spawn(
    process.execPath,
    [resolve('packages/cli/main.ts'), '--port', String(port), '--host', '127.0.0.1', '--db-path', dbPath],
    {
      env: {
        HOME: join(run, 'home'),
        TMPDIR: join(run, 'tmp'),
        PATH: `${join(run, 'bin')}:/usr/bin:/bin`,
        NODE_ENV: 'test',
        HYPERNEO_DATA_DIR: join(run, 'data'),
        HYPERNEO_WORKSPACE_PATH: join(run, 'workspace'),
        HYPERNEO_SPACE: space,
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
    while (!(await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false))) {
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
    return await use(hub);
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
    webhookEnabled: false,
    pollingEnabled: true,
  });
const poll = async (hub: MessageHub) => {
  await hub.request('space.github.pollOnce', {});
  const paths = readFileSync(requestLog, 'utf8');
  return {
    sessionRepo: paths.includes('/repos/synthetic/session-repo'),
    spaceRepo: paths.includes('/repos/synthetic/space-repo'),
  };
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
  const { spaceId, polled } = await daemon('on', async (hub) => {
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
    return { spaceId: space.id, polled: await poll(hub) };
  });
  evidence.spaceOn = polled;
  assert.deepEqual(polled, { sessionRepo: true, spaceRepo: true });

  const before = spaceRow();
  assert.equal(before.length, 1);
  evidence.spaceOff = await daemon('off', async (hub) => {
    evidence.refusedWatch = await watch(hub, spaceId, 'other').then(() => null, String);
    return poll(hub);
  });
  evidence.spaceRowUnchanged = JSON.stringify(spaceRow()) === JSON.stringify(before);
  assert.deepEqual(evidence.spaceOff, { sessionRepo: true, spaceRepo: false });
  assert.match(String(evidence.refusedWatch), /not initialized for scope/);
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
