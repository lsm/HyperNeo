import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
const delayMs = 1_350;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
process.env.HYPERNEO_TEST_OWN_PROCESSES = '1';
mkdirSync(join(run, 'data'), { recursive: true });

const source = join(run, 'source');
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', ...args],
    { cwd, stdio: 'pipe' }
  );
mkdirSync(source);
git(source, 'init', '-q', '-b', 'main');
writeFileSync(join(source, 'tracked.txt'), 'original');
git(source, 'add', '.');
git(source, 'commit', '-q', '-m', 'initial');
git(source, 'switch', '-q', '-c', 'dev');
writeFileSync(join(source, 'draft.txt'), 'untracked');

const armed = join(run, 'hold-next');
const slowStart = join(run, 'slow-start.ts');
writeFileSync(
  slowStart,
  `import { existsSync, readFileSync, rmSync } from 'node:fs';
const start = Bun.spawn;
Bun.spawn = (command, ...rest) => {
  const args = Array.isArray(command) ? command : (command?.cmd ?? []);
  if (existsSync(${JSON.stringify(armed)}) &&
      args.join(' ').includes(readFileSync(${JSON.stringify(armed)}, 'utf8'))) {
    rmSync(${JSON.stringify(armed)});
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
    ...getConfig({
      host: '127.0.0.1',
      port: 0,
      dbPath: join(run, 'data/daemon.db'),
      workspaceRoot: join(run, 'home'),
    }),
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
  await new Promise((done) => setTimeout(done, 500));

  const worst: Record<string, number> = {};
  const measure = async <T>(name: string, held: string, act: () => Promise<T>) => {
    writeFileSync(armed, held);
    let last = performance.now();
    let worstBlockMs = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      worstBlockMs = Math.max(worstBlockMs, now - last - 5);
      last = now;
    }, 5);
    let settled = false;
    const started = performance.now();
    const pending = act().finally(() => (settled = true));
    while (!settled) {
      await hub.request('system.health', {});
      await new Promise((done) => setTimeout(done, 20));
    }
    const result = await pending;
    clearInterval(timer);
    worst[name] = Math.round(worstBlockMs);
    assert.equal(existsSync(armed), false, `${name} should have started the held git command`);
    assert.ok(performance.now() - started >= delayMs, 'git should have been started slowly');
    return result;
  };

  const branches = await measure('git.branches', 'rev-parse --git-dir', () =>
    hub.request<Record<string, unknown>>('git.branches', { path: source })
  );
  assert.deepEqual(branches, {
    isGitRepo: true,
    gitRoot: source,
    currentBranch: 'dev',
    defaultBranch: 'main',
    branches: ['dev', 'main'],
    isDirty: true,
  });
  const id = crypto.randomUUID();
  const worktree = await measure('create worktree', 'worktree add', () =>
    app.sessionManager.getWorktreeManager().createWorktree({ sessionId: id, repoPath: source })
  );
  assert.ok(worktree && existsSync(join(worktree.worktreePath, 'tracked.txt')));
  writeFileSync(join(worktree.worktreePath, 'tracked.txt'), 'changed');
  git(worktree.worktreePath, 'commit', '-qam', 'worker commit');
  const at = new Date().toISOString();
  await app.db.createSession({
    id,
    title: 'Synthetic session',
    workspacePath: worktree.worktreePath,
    worktree,
    createdAt: at,
    lastActiveAt: at,
    status: 'active',
    config: { model: 'claude-sonnet-4-5-20250929', maxTokens: 8192, temperature: 1 },
    metadata: {
      messageCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalCost: 0,
      toolCallCount: 0,
    },
  });
  const archive = await measure('session.archive', `rev-parse --verify ${worktree.branch}`, () =>
    hub.request<{
      requiresConfirmation?: boolean;
      commitStatus?: { commits: { message: string }[] };
    }>('session.archive', { sessionId: id })
  );
  assert.equal(archive.requiresConfirmation, true);
  assert.deepEqual(
    archive.commitStatus?.commits.map(({ message }) => message),
    ['worker commit']
  );
  console.log(JSON.stringify({ startDelayMs: delayMs, worstBlockMs: worst }));
  for (const [name, ms] of Object.entries(worst))
    assert.ok(ms < 250, `${name} blocked the event loop for ${ms} ms`);
} finally {
  await transport.close();
  await app.cleanup();
}
