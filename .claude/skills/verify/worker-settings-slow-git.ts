import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import type { Result, WorkStarted } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
const delayMs = 1_350;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
process.env.HYPERNEO_TEST_OWN_PROCESSES = '1';
mkdirSync(join(run, 'data'), { recursive: true });
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o700);

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', ...args],
    { cwd, stdio: 'pipe' }
  );
const remote = join(run, 'remote');
const source = join(run, 'source');
mkdirSync(remote);
git(remote, 'init', '-q', '-b', 'dev');
writeFileSync(join(remote, 'AGENTS.md'), '## Verify\nUse the synthetic proof.\n');
git(remote, 'add', '.');
git(remote, 'commit', '-q', '-m', 'initial');
git(run, 'clone', '-q', remote, source);

const held = join(run, 'held');
const slowStart = join(run, 'slow-start.ts');
writeFileSync(
  slowStart,
  `import { existsSync, writeFileSync } from 'node:fs';
const start = Bun.spawn;
Bun.spawn = (command, ...rest) => {
  const args = Array.isArray(command) ? command : (command?.cmd ?? []);
  if (args.includes('--error-unmatch') && !existsSync(${JSON.stringify(held)})) {
    writeFileSync(${JSON.stringify(held)}, '');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${delayMs});
  }
  return start(command, ...rest);
};
`
);
const NativeWorker = globalThis.Worker;
globalThis.Worker = class extends NativeWorker {
  constructor(address: string | URL, options?: WorkerOptions) {
    super(
      address,
      String(address).endsWith('spawn-worker.ts') ? { ...options, preload: [slowStart] } : options
    );
  }
} as typeof Worker;
await import(slowStart);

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
  assert.notEqual(app.server.port, 8399);
  await app.jobProcessor.stop();
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  await hub.request('settings.global.update', { updates: { workerSandbox: 'always' } });
  await hub.request('customEndpoints.add', {
    endpoint: {
      id: 'synthetic',
      name: 'Synthetic',
      type: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:1',
      models: [{ id: 'synthetic', name: 'Synthetic' }],
    },
  });
  const { servers } = await hub.request<{ servers: { id: string }[] }>('mcp.registry.list', {});
  for (const { id } of servers)
    await hub.request('mcp.registry.setEnabled', { id, enabled: false });
  await hub.request('models.list', { forceRefresh: true });
  await new Promise((done) => setTimeout(done, 500));

  let last = performance.now();
  let worstBlockMs = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    worstBlockMs = Math.max(worstBlockMs, now - last - 5);
    last = now;
  }, 5);
  let settled = false;
  const began = performance.now();
  const pending = hub
    .request<Result<WorkStarted>>(
      'operation.invoke',
      {
        name: 'work.start',
        input: {
          adapter: 'hyperneo',
          place: { machine: hostname(), folder: source, name: 'Synthetic source' },
          title: 'Synthetic worker',
          message: 'Synthetic placement only',
          provider: 'custom:synthetic',
          model: 'synthetic',
          effort: 'high',
          preparation: { pack: 'coding', parameters: { target: 'dev' } },
        },
      },
      { timeout: 30_000 }
    )
    .finally(() => (settled = true));
  while (!settled) {
    await hub.request('system.health', {});
    await new Promise((done) => setTimeout(done, 20));
  }
  const started = await pending;
  clearInterval(timer);
  assert.ok(started.ok, JSON.stringify(started));
  assert.ok(existsSync(held), 'the settings check should have started git');
  assert.ok(performance.now() - began >= delayMs, 'git should have been started slowly');
  const worker = app.db.getSession(started.value.ref.id)!.workspacePath!;
  const settings = JSON.parse(readFileSync(join(worker, '.claude/settings.local.json'), 'utf8'));
  assert.equal(settings.sandbox.enabled, true);
  assert.deepEqual(settings.permissions.allow, [`Edit(/${worker}/**)`]);
  console.log(JSON.stringify({ startDelayMs: delayMs, worstBlockMs: Math.round(worstBlockMs) }));
  assert.ok(worstBlockMs < 250, `the event loop stopped for ${Math.round(worstBlockMs)} ms`);
} finally {
  await transport.close();
  await app.cleanup();
}
process.exit(0);
