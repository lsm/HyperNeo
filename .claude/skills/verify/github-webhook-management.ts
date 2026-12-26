import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
for (const name of ['workspace', 'evidence', 'data']) mkdirSync(join(run, name), { recursive: true });
const statePath = join(run, 'evidence/hook.json');
const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const { port } = probe;
probe.stop(true);
assert.notEqual(port, 8399);

const hook = () => JSON.parse(readFileSync(statePath, 'utf8'));
const requests = () => readFileSync(`${statePath}.requests`, 'utf8').split('\n').filter(Boolean);
const count = (line: string) => requests().filter((entry) => entry === line).length;
const hooks = '/repos/synthetic/space-repo/hooks';

async function until(done: () => boolean, what: string) {
  const end = Date.now() + 30_000;
  while (!done()) {
    assert(Date.now() < end, `timed out waiting for ${what}`);
    await Bun.sleep(100);
  }
}

async function daemon<T>(label: string, use: (hub: MessageHub) => Promise<T>): Promise<T> {
  let log = '';
  const child = spawn(
    process.execPath,
    [
      '--preload',
      resolve('.claude/skills/verify/github-webhook-management-github.ts'),
      resolve('packages/daemon/main.ts'),
    ],
    {
      env: {
        HOME: join(run, 'home'),
        TMPDIR: join(run, 'tmp'),
        PATH: '/usr/bin:/bin',
        NODE_ENV: 'test',
        HYPERNEO_DATA_DIR: join(run, 'data'),
        HYPERNEO_WORKSPACE_PATH: join(run, 'workspace'),
        HYPERNEO_SPACE: 'on',
        HYPERNEO_PORT: String(port),
        HYPERNEO_HOST: '127.0.0.1',
        HYPERNEO_PUBLIC_URL: `http://127.0.0.1:${port}`,
        GH_TOKEN: 'synthetic-not-a-token',
        SYNTHETIC_GITHUB_STATE: statePath,
        DB_PATH: join(run, 'data/daemon.db'),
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
    return await use(hub);
  } finally {
    await transport?.close();
    child.kill('SIGTERM');
    const code = await done;
    writeFileSync(join(run, `evidence/daemon-${label}.log`), log);
    assert.equal(code, 0, log.slice(-1500));
  }
}

const sha = 'a'.repeat(40);
const repository = {
  name: 'space-repo',
  full_name: 'synthetic/space-repo',
  owner: { login: 'synthetic' },
};
const sender = { login: 'reviewer', type: 'User' };
const now = new Date().toISOString();
const deliver = async (event: string, payload: Record<string, unknown>, secret: string) => {
  const body = JSON.stringify({ ...payload, repository, sender });
  const response = await fetch(`http://127.0.0.1:${port}/webhook/github/space`, {
    method: 'POST',
    headers: {
      'X-Hub-Signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
      'X-GitHub-Event': event,
      'X-GitHub-Delivery': crypto.randomUUID(),
    },
    body,
  });
  return { status: response.status, body: (await response.json()) as { spaces?: number } };
};

type Watched = { watchedRepo: { webhookActive: boolean | null; webhookRemoteId: number | null } };
const evidence: Record<string, unknown> = {};
try {
  const spaceId = await daemon('install', async (hub) => {
    const space = await hub.request<{ id: string }>('space.create', {
      name: 'Synthetic',
      workspacePath: join(run, 'workspace'),
    });
    const target = { spaceId: space.id, owner: 'synthetic', repo: 'space-repo' };
    await hub.request('space.github.watchRepo', { ...target, pollingEnabled: false });
    const installed = await hub.request<Watched>('space.github.autoConfigureWebhook', target);
    assert.equal(installed.watchedRepo.webhookRemoteId, 41);
    assert.equal(count(`POST ${hooks}`), 1);
    const checked = await hub.request<Watched>('space.github.checkWebhook', target);
    assert.equal(checked.watchedRepo.webhookActive, true);

    const { secret } = hook().config;
    const pull = await deliver(
      'pull_request',
      {
        action: 'opened',
        number: 7,
        pull_request: {
          number: 7, title: 'Synthetic', state: 'open', user: sender,
          html_url: 'https://github.com/synthetic/space-repo/pull/7',
          head: { sha, ref: 'topic' }, base: { ref: 'dev' }, created_at: now, updated_at: now,
        },
      },
      secret
    );
    const status = await deliver(
      'status',
      { id: 5, sha, state: 'success', context: 'ci', created_at: now, updated_at: now },
      secret
    );
    const deployment = await deliver(
      'deployment_status',
      {
        action: 'created',
        deployment: { id: 9, sha, ref: 'topic', environment: 'preview', created_at: now },
        deployment_status: { id: 10, state: 'success', created_at: now, updated_at: now },
      },
      secret
    );
    evidence.deliveries = { pull, status, deployment };
    for (const delivery of [pull, status, deployment]) {
      assert.equal(delivery.status, 200);
      assert.equal(delivery.body.spaces, 1);
    }
    assert.equal(count(`GET /repos/synthetic/space-repo/commits/${sha}/pulls`), 2);
    return space.id;
  });

  const target = { spaceId, owner: 'synthetic', repo: 'space-repo' };
  const stale = hook();
  writeFileSync(statePath, JSON.stringify({ ...stale, events: ['push', 'pull_request'] }));
  await daemon('repair', async (hub) => {
    await until(() => count(`PATCH ${hooks}/41`) === 1, 'the start-up repair');
    await until(() => hook().events.includes('status'), 'the repaired events');
    const health = await hub.request<{ webhook: { configured: number; active: number } }>(
      'space.github.health',
      { spaceId }
    );
    evidence.health = health.webhook;
    assert.equal(health.webhook.configured, 1);
    assert.equal(health.webhook.active, 1);
    await hub.request('space.github.unwatchRepo', target);
    assert.equal(count(`DELETE ${hooks}/41`), 1);
    assert.equal(hook(), null);
  });
  evidence.requests = requests();
  evidence.pass = true;
} finally {
  writeFileSync(
    join(run, 'evidence/github-webhook-management.json'),
    JSON.stringify(evidence, null, 2)
  );
}
