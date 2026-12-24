import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { PlaceGroup } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
const delayMs = 1_350;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));

const sessions = join(
  run,
  'home/Library/Application Support/Claude/claude-code-sessions/account/scope'
);
mkdirSync(sessions, { recursive: true });
const repo = join(run, 'projects/checkout');
mkdirSync(repo, { recursive: true });
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@example.test', ...args], {
    cwd: repo,
  });
git('init', '-q');
git('commit', '-q', '--allow-empty', '--no-gpg-sign', '-m', 'first');
git('remote', 'add', 'backup', 'https://example.test/other/backup.git');
git('remote', 'add', 'origin', 'https://example.test/synthetic/named-repo.git');
writeFileSync(
  join(sessions, 'local_0.json'),
  JSON.stringify({
    sessionId: 'local_0',
    cliSessionId: 'cli-0',
    cwd: repo,
    title: 'Synthetic chat',
    isArchived: false,
    lastActivityAt: 1_000,
  })
);
writeFileSync(join(run, 'bin/claude'), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });

const slowStart = join(run, 'slow-start.ts');
writeFileSync(
  slowStart,
  `const start = Bun.spawn;
Bun.spawn = (command, ...rest) => {
  const args = Array.isArray(command) ? command : command.cmd;
  if (args.includes('--is-shallow-repository'))
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${delayMs});
  return start(command, ...rest);
};
`
);
const NativeWorker = globalThis.Worker;
globalThis.Worker = class extends NativeWorker {
  constructor(url: string | URL, options?: WorkerOptions) {
    super(
      url,
      String(url).endsWith('spawn-worker.ts') ? { ...options, preload: [slowStart] } : options
    );
  }
} as typeof Worker;
await import(slowStart);

const app = await createDaemonApp({
  config: getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
await app.jobProcessor.stop();
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
});
try {
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.initialize();
  const find = () =>
    hub.request<{ places: PlaceGroup[]; unreachable: unknown[] }>('operation.invoke', {
      name: 'work.find',
      input: { adapters: ['claude-desktop'], idPrefix: 'local_0', localOnly: true, limit: 5 },
    });
  await new Promise((done) => setTimeout(done, 500));
  let last = performance.now();
  let worstBlockMs = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    worstBlockMs = Math.max(worstBlockMs, now - last - 5);
    last = now;
  }, 5);
  const health: number[] = [];
  let found: Awaited<ReturnType<typeof find>> | undefined;
  const started = performance.now();
  const pending = find().then((result) => (found = result));
  while (!found) {
    const at = performance.now();
    await hub.request('system.health', {});
    health.push(performance.now() - at);
    await new Promise((done) => setTimeout(done, 20));
  }
  await pending;
  const answerMs = performance.now() - started;
  clearInterval(timer);
  console.log(
    JSON.stringify({
      startDelayMs: delayMs,
      answerMs: Math.round(answerMs),
      worstBlockMs: Math.round(worstBlockMs),
      slowestHealthMs: Math.round(Math.max(...health)),
      healthReplies: health.length,
    })
  );
  const place = found!.places.find((group) => group.place.folder === repo)?.place;
  assert.equal(place?.repoName, 'named-repo');
  assert.deepEqual(place?.remotes, [
    'https://example.test/synthetic/named-repo.git',
    'https://example.test/other/backup.git',
  ]);
  assert.match(place?.codeIdentity ?? '', /^git:[a-f0-9]{40}$/);
  assert.ok(answerMs >= delayMs, 'git should have been started slowly');
  assert.ok(worstBlockMs < 250, `the event loop blocked for ${Math.round(worstBlockMs)} ms`);
} finally {
  await transport.close();
  await app.cleanup();
}
