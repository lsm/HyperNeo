import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { ExternalEventStore } from '../../../packages/space/src/external-events/external-event-store.ts';

const run = resolve(process.argv[2]);
const space = process.env.HYPERNEO_SPACE === 'off' ? 'off' : 'on';
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
for (const name of ['workspace', 'evidence', 'bin', 'data'])
  mkdirSync(join(run, name), { recursive: true });
writeFileSync(
  join(run, 'bin/gh'),
  `#!${process.execPath}
const args=process.argv.slice(2);if(args[0]!=='api')process.exit(2);
const path=args.find(a=>a.startsWith('/'));if(!path)process.exit(2);
if(args.includes('--include'))process.stdout.write('HTTP/2.0 200 OK\\r\\nContent-Type: application/json\\r\\nX-RateLimit-Remaining: 4900\\r\\nX-RateLimit-Limit: 5000\\r\\nX-RateLimit-Reset: 4000000000\\r\\n\\r\\n');
const open={number:7,state:'open',updated_at:'2026-01-02T00:00:00Z',head:{sha:'a'.repeat(40),repo:{full_name:'synthetic/widgets'}}};
process.stdout.write(JSON.stringify(path==='/user'?{login:'synthetic-self'}:/\\/pulls\\?/.test(path)?[open]:[]));
`,
  { mode: 0o700 }
);

const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const { port } = probe;
probe.stop(true);
assert.notEqual(port, 8399);
let log = '';
const child = spawn(
  process.execPath,
  [resolve('packages/cli/main.ts'), '--port', String(port), '--host', '127.0.0.1', '--db-path', join(run, 'data/daemon.db')],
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

const evidence: Record<string, unknown> = { space };
let transport: WebSocketClientTransport | null = null;
try {
  const end = Date.now() + 30_000;
  while (!(await fetch(`http://127.0.0.1:${port}`).then(() => true, () => false))) {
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

  if (space === 'off') {
    for (const method of ['space.github.health', 'space.github.pollOnce']) {
      const refusal = await hub.request(method, { spaceId: 'none' }).then(() => null, String);
      assert.match(String(refusal), /No handler|Unknown|not found/i);
      evidence[method] = refusal;
    }
  } else {
    const created = await hub.request<{ id: string }>('space.create', {
      name: 'Synthetic health',
      workspacePath: join(run, 'workspace'),
    });
    const spaceId = created.id;
    const call = <T>(method: string, data: Record<string, unknown> = {}) =>
      hub.request<T>(`space.github.${method}`, { spaceId, ...data });
    await call('watchRepo', { owner: 'synthetic', repo: 'widgets', webhookSecret: 'synthetic-secret', webhookEnabled: true });
    await call('watchRepo', { owner: 'synthetic', repo: 'widgets', pollingEnabled: true });
    await call('setPollingEnabled', { enabled: true });
    const scoped = await call<Record<string, unknown>>('pollOnce');
    const all = await hub.request<Record<string, unknown>>('space.github.pollOnce', {});
    evidence.polls = { scoped, all, watched: await call('listWatchedRepos') };
    assert.equal(scoped.errors, 1);
    assert.equal(all.errors, 1);

    const db = new Database(join(run, 'data/daemon.db'));
    db.exec('PRAGMA busy_timeout = 5000');
    const store = new ExternalEventStore(db as never);
    const now = Date.now();
    for (const [index, suffix] of ['status_failure', 'status_success', 'thread_resolved', 'suite_failed', 'enqueued'].entries()) {
      const id = `event-${index}`;
      store.store({
        id,
        spaceId,
        source: 'github',
        topic: `github/synthetic/widgets/pull_request/7.${suffix}`,
        dedupeKey: id,
        occurredAt: now - 1000,
        ingestedAt: now - 1000,
        summary: 'synthetic',
        payload: {},
      });
    }
    store.registerExpectedDelivery('event-0', 'delivery-0', {
      workflowRunId: 'run',
      taskId: 'task',
      nodeId: 'node',
      agentName: 'coder',
    });
    store.markDeliveryFailed('event-0', 'delivery-0', { reason: 'synthetic failure', terminal: true });
    db.close();

    const full = await call<Record<string, any>>('health');
    const lightweight = await call<Record<string, any>>('health', { lightweight: true });
    assert.equal(full.polling.pollingRepoCount, 1);
    assert.equal(full.polling.neverPolledRepoCount, 0);
    assert.equal(full.reactions.trackedPullRequests, 1);
    assert.equal(full.webhook.configured, 1);
    assert.equal(full.recentErrorTotal, 1);
    assert.equal(full.eventTypes.find((row: any) => row.type === 'status').count, 2);
    evidence.health = full;
    evidence.lightweight = lightweight;
    evidence.listConfig = await call('listConfig');
    await call('disable');
    evidence.disabledPoll = await call('pollOnce');
    assert.deepEqual(evidence.disabledPoll, { count: 0 });
  }
  evidence.pass = true;
} finally {
  await transport?.close();
  child.kill('SIGTERM');
  await done;
  writeFileSync(join(run, 'evidence/daemon.log'), log);
  writeFileSync(join(run, 'evidence/space-github-health.json'), JSON.stringify(evidence, null, 2));
}
