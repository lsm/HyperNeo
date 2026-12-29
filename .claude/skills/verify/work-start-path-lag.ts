import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { mock } from 'bun:test';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
process.env.HYPERNEO_TEST_OWN_PROCESSES = '1';
process.env.TEST_WORKTREE_BASE_DIR = join(run, 'worktrees');

const source = join(run, 'source');
const missing = join(run, 'missing');
fs.mkdirSync(source);
const git = (...args: string[]) => execFileSync('git', args, { cwd: source });
git('init', '-q', '-b', 'main');
fs.writeFileSync(join(source, 'tracked.txt'), 'synthetic');
git('add', '.');
execFileSync('git', ['commit', '-qm', 'fixture'], {
  cwd: source,
  env: {
    ...process.env,
    GIT_AUTHOR_NAME: 'Synthetic',
    GIT_AUTHOR_EMAIL: 'synthetic@example.invalid',
    GIT_COMMITTER_NAME: 'Synthetic',
    GIT_COMMITTER_EMAIL: 'synthetic@example.invalid',
  },
});

const delayMs = 1200;
let held: string | undefined;
let counts = { sync: 0, async: 0 };
let started = Promise.withResolvers<number>();
function hit(path: unknown, kind: keyof typeof counts) {
  if (!held || path !== held) return false;
  held = undefined;
  counts[kind]++;
  started.resolve(performance.now());
  return true;
}

mock.module('node:fs', () => ({
  ...fs,
  existsSync: new Proxy(fs.existsSync, {
    apply(target, self, args) {
      if (hit(args[0], 'sync')) Bun.sleepSync(delayMs);
      return Reflect.apply(target, self, args);
    },
  }),
}));
mock.module('node:fs/promises', () => ({
  ...fsp,
  access: new Proxy(fsp.access, {
    async apply(target, self, args) {
      if (hit(args[0], 'async')) await Bun.sleep(delayMs);
      return Reflect.apply(target, self, args);
    },
  }),
}));

const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
    disableGoalProcessing: true,
  },
  verbose: false,
});
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
});
try {
  await app.jobProcessor.stop();
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();

  await hub.request('settings.global.update', { updates: { workerSandbox: 'off' } });
  await hub.request('customEndpoints.add', {
    endpoint: {
      id: 'synthetic',
      name: 'Synthetic',
      type: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:1',
      models: [{ id: 'synthetic', name: 'Synthetic' }],
    },
  });
  await hub.request('models.list', { forceRefresh: true });

  async function measure<T>(name: string, path: string, request: () => Promise<T>) {
    held = path;
    counts = { sync: 0, async: 0 };
    started = Promise.withResolvers<number>();
    const pending = request();
    const responded = await Promise.race([
      started.promise,
      pending.then((reply) => {
        throw new Error(`${name} did not check the held path: ${JSON.stringify(reply)}`);
      }),
    ]);
    const health = await hub.request<{ status: string }>('system.health', {});
    assert.equal(health.status, 'ok');
    const healthMs = performance.now() - responded;
    const result = await pending;
    return { result, proof: { name, delayMs, healthMs, ...counts } };
  }

  const branches = await measure('git.branches', join(source, '.git'), () =>
    hub.request<{ gitRoot: string; currentBranch: string }>('git.branches', { path: source })
  );
  assert.equal(branches.result.gitRoot, source);
  assert.equal(branches.result.currentBranch, 'main');

  const start = await measure('work.start', missing, () =>
    hub.request<{ ok: boolean; code: string; reason: string }>('operation.invoke', {
      name: 'work.start',
      input: {
        adapter: 'hyperneo',
        provider: 'custom:synthetic',
        model: 'synthetic',
        effort: 'high',
        place: { machine: hostname(), folder: missing, name: 'Missing project' },
        title: 'Synthetic task',
        message: 'Synthetic task',
      },
    })
  );
  assert.equal(start.result.ok, false);
  assert.match(JSON.stringify(start.result), /does not exist/);
  const { getProjectShortKey } = await import('../../../packages/daemon/src/lib/worktree-path-utils.ts');
  const sentinel = join(run, 'worktrees', getProjectShortKey(source), '.hyperneo-repo-root');
  const created = await measure('session.create', sentinel, () =>
    hub.request<{ sessionId: string; session: { workspacePath: string } }>('session.create', {
      workspacePath: source,
      worktreeMode: 'worktree',
      title: 'Synthetic checkout',
      config: { provider: 'custom:synthetic', model: 'synthetic', thinkingLevel: 'high' },
    })
  );
  const folder = created.result.session.workspacePath;
  assert.notEqual(folder, source);
  assert.equal(fs.readFileSync(join(folder, 'tracked.txt'), 'utf8'), 'synthetic');
  assert.equal(fs.readFileSync(sentinel, 'utf8'), source);
  const proof = [branches.proof, start.proof, created.proof];
  console.log(JSON.stringify(proof));
  for (const row of proof) {
    assert.equal(row.sync, 0, `${row.name} still checks paths synchronously`);
    assert.equal(row.async, 1);
    assert.ok(row.healthMs < 250, `${row.name} delayed system.health`);
  }
} finally {
  await transport.close();
  await app.cleanup();
}
