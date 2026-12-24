import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { recordWorkerStarted } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
const delayMs = 1_350;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
process.env.HYPERNEO_TEST_OWN_PROCESSES = '1';
mkdirSync(join(run, 'data'), { recursive: true });

const source = join(run, 'source');
const origin = join(run, 'origin.git');
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', ...args],
    { cwd, stdio: 'pipe' }
  );
mkdirSync(source);
git(run, 'init', '-q', '--bare', '-b', 'dev', origin);
git(source, 'init', '-q', '-b', 'dev');
git(source, 'commit', '-q', '--allow-empty', '-m', 'initial');
git(source, 'remote', 'add', 'origin', origin);
git(source, 'push', '-q', '-u', 'origin', 'dev');

const armed = join(run, 'hold-next');
const slowStart = join(run, 'slow-start.ts');
writeFileSync(
  slowStart,
  `import { existsSync, readFileSync, rmSync } from 'node:fs';
const start = Bun.spawn;
Bun.spawn = (command, ...rest) => {
  const args = Array.isArray(command) ? command : (command?.cmd ?? []);
  if (existsSync(${JSON.stringify(armed)}) &&
      args.join(' ').endsWith(readFileSync(${JSON.stringify(armed)}, 'utf8'))) {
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
  const id = crypto.randomUUID();
  const worktree = await app.sessionManager
    .getWorktreeManager()
    .createWorktree({ sessionId: id, repoPath: source });
  assert.ok(worktree);
  writeFileSync(join(worktree.worktreePath, 'draft.txt'), 'unsaved work');
  const at = new Date().toISOString();
  await app.db.createSession({
    id,
    title: 'Synthetic worker',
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
  recordWorkerStarted(
    app.db.getDatabase(),
    { adapter: 'hyperneo', id },
    {
      startedBy: 'synthetic',
      machine: 'synthetic',
      harness: 'hyperneo',
      folder: source,
      checkout: worktree.worktreePath,
    }
  );
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  await new Promise((done) => setTimeout(done, 500));

  const measure = async (name: string, data: Record<string, unknown>, held: string) => {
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
    const pending = hub
      .request<Record<string, unknown>>(name, data)
      .finally(() => (settled = true));
    while (!settled) {
      await hub.request('system.health', {});
      await new Promise((done) => setTimeout(done, 20));
    }
    const reply = await pending;
    const answerMs = Math.round(performance.now() - started);
    clearInterval(timer);
    console.log(
      JSON.stringify({ name, startDelayMs: delayMs, answerMs, worstBlockMs: Math.round(worstBlockMs), reply })
    );
    assert.equal(existsSync(armed), false, `${name} should have started the held git command`);
    assert.ok(answerMs >= delayMs, 'git should have been started slowly');
    return { reply, worstBlockMs };
  };

  const status = await measure(
    'operation.invoke',
    { name: 'work.folder.status', input: { ref: { adapter: 'hyperneo', id } } },
    '--path-format=absolute --git-dir'
  );
  const archive = await measure(
    'session.archive',
    { sessionId: id, confirmed: true },
    'rev-parse --show-toplevel'
  );
  assert.deepEqual(status.reply.value, { state: 'leftovers', paths: ['draft.txt'], count: 1 });
  assert.equal((await app.db.getSession(id))?.status, 'archived');
  assert.deepEqual(archive.reply.worktree, {
    directory: worktree.worktreePath,
    removed: false,
    reason: 'The worktree has uncommitted changes; kept.',
  });
  assert.ok(existsSync(join(worktree.worktreePath, 'draft.txt')), 'unsaved work must survive');
  for (const [name, { worstBlockMs }] of Object.entries({ status, archive }))
    assert.ok(worstBlockMs < 250, `${name} blocked the event loop for ${Math.round(worstBlockMs)} ms`);
} finally {
  await transport.close();
  await app.cleanup();
}
