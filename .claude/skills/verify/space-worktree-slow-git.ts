import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
const slowMs = 1_350;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
process.env.HYPERNEO_TEST_OWN_PROCESSES = '1';
mkdirSync(join(run, 'data'), { recursive: true });

const source = join(run, 'source');
const git = (...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', ...args],
    { cwd: source, encoding: 'utf8' }
  );
mkdirSync(source);
git('init', '-q', '-b', 'dev');
writeFileSync(join(source, 'tracked.txt'), 'original');
git('add', '.');
git('commit', '-q', '-m', 'initial');

const armed = join(run, 'slow-next');
writeFileSync(
  join(run, 'bin/git'),
  `#!/bin/sh
if [ -f '${armed}' ]; then
  case "$*" in
    "$(cat '${armed}')"*) rm '${armed}'; sleep ${slowMs / 1000} ;;
  esac
fi
exec '${Bun.which('git')}' "$@"
`,
  { mode: 0o700 }
);

const app = await createDaemonApp({
  config: {
    ...getConfig({
      host: '127.0.0.1',
      port: 0,
      dbPath: join(run, 'data/daemon.db'),
      workspaceRoot: source,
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
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  const operation = <T>(name: string, input: unknown) =>
    hub.request<T>('operation.invoke', { name, input });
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
  const { id: spaceId } = await hub.request<{ id: string }>('space.create', {
    name: 'Synthetic',
    workspacePath: source,
    defaultModel: 'synthetic',
  });
  const { id: taskId } = await operation<{ id: string }>('task.create', {
    spaceId,
    title: 'Synthetic task',
  });
  await new Promise((done) => setTimeout(done, 500));

  const worst: Record<string, number> = {};
  const measure = async (name: string, slow: string, act: () => unknown, ended: () => boolean) => {
    writeFileSync(armed, slow);
    let last = performance.now();
    let worstBlockMs = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      worstBlockMs = Math.max(worstBlockMs, now - last - 5);
      last = now;
    }, 5);
    const began = performance.now();
    await act();
    while (!ended()) {
      assert.ok(performance.now() - began < 10_000, `${name} did not finish`);
      await hub.request('system.health', {});
      await new Promise((done) => setTimeout(done, 20));
    }
    await new Promise((done) => setTimeout(done, 50));
    clearInterval(timer);
    worst[name] = Math.round(worstBlockMs);
    assert.equal(existsSync(armed), false, `${name} should have run the slow git command`);
    assert.ok(performance.now() - began >= slowMs, 'git should have been slow');
  };
  const worktreePath = () =>
    (
      app.db
        .getDatabase()
        .prepare('SELECT path FROM space_worktrees WHERE task_id = ?')
        .get(taskId) as { path: string } | null
    )?.path;

  await measure(
    'task.start',
    'worktree add',
    async () => {
      const started = await operation<{ accepted: boolean }>('task.start', {
        taskId,
        requestKey: 'synthetic-start',
      });
      assert.equal(started.accepted, true, JSON.stringify(started));
    },
    () => worktreePath() !== undefined
  );
  const worktree = worktreePath()!;
  assert.ok(existsSync(join(worktree, 'tracked.txt')));
  assert.match(git('branch', '--list', 'space/*'), /space\/synthetic-task/);

  const status = async () => (await operation<{ status: string }>('task.get', { taskId })).status;
  await operation('task.transition', { taskId, status: 'cancelled' });
  for (let n = 0; n < 200 && (await status()) !== 'cancelled'; n++)
    await new Promise((done) => setTimeout(done, 50));
  assert.equal(await status(), 'cancelled');
  await measure(
    'task archive',
    'worktree remove',
    () => operation('task.transition', { taskId, status: 'archived' }),
    () => worktreePath() === undefined
  );
  assert.equal(existsSync(worktree), false);
  assert.equal(git('branch', '--list', 'space/*'), '');
  console.log(JSON.stringify({ slowGitMs: slowMs, worstBlockMs: worst }));
  for (const [name, ms] of Object.entries(worst))
    assert.ok(ms < 250, `${name} blocked the event loop for ${ms} ms`);
} finally {
  await transport.close();
  await app.cleanup();
}
process.exit(0);
