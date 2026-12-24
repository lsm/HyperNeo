import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { withCodingWorkerStartBrief } from '../../../packages/daemon/src/lib/neo/packs/coding/worker-worktree-brief.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
const delayMs = 1_350;
const changedFiles = 2_000;
const pullRequest = 'https://github.com/synthetic/handoff/pull/7';
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'data'), { recursive: true });
writeFileSync(join(run, 'bin/gh'), `#!/bin/sh\nprintf '[{"url":"${pullRequest}"}]'\n`, {
  mode: 0o700,
});

const checkout = join(run, 'checkout');
mkdirSync(checkout);
const git = (...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', ...args],
    { cwd: checkout, stdio: 'pipe' }
  );
git('init', '-q', '-b', 'handoff');
writeFileSync(join(checkout, 'old-name.txt'), 'kept content\n');
git('add', 'old-name.txt');
git('commit', '-q', '-m', 'unpushed work');
git('mv', 'old-name.txt', 'new-name.txt');
for (let index = 0; index < changedFiles; index++)
  writeFileSync(join(checkout, `unfinished-${String(index).padStart(4, '0')}.txt`), 'x');

const slowStart = join(run, 'slow-start.ts');
writeFileSync(
  slowStart,
  `const start = Bun.spawn;
let held = false;
Bun.spawn = (command, ...rest) => {
  const args = Array.isArray(command) ? command : (command?.cmd ?? []);
  if (!held && args.some((part) => /(^|\\/)git$/.test(part)) && args.includes('status')) {
    held = true;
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
  await new Promise((done) => setTimeout(done, 500));

  let last = performance.now();
  let worstBlockMs = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    worstBlockMs = Math.max(worstBlockMs, now - last - 5);
    last = now;
  }, 5);
  let settled = false;
  let healthReplies = 0;
  const started = performance.now();
  const pending = withCodingWorkerStartBrief('Continue.', {
    replacedWorker: { folder: checkout },
  }).finally(() => (settled = true));
  while (!settled) {
    await hub.request('system.health', {});
    healthReplies++;
    await new Promise((done) => setTimeout(done, 20));
  }
  const brief = await pending;
  const answerMs = performance.now() - started;
  clearInterval(timer);
  console.log(
    JSON.stringify({
      startDelayMs: delayMs,
      changedFiles,
      answerMs: Math.round(answerMs),
      worstBlockMs: Math.round(worstBlockMs),
      healthReplies,
    })
  );
  assert.match(brief, /^Branch: handoff$/m);
  assert.match(brief, /^R {2}new-name\.txt$/m);
  assert.match(brief, /^\?\? unfinished-0000\.txt$/m);
  assert.match(brief, /^\.\.\. and 1951 more$/m);
  assert.match(brief, /^[0-9a-f]+ unpushed work$/m);
  assert.ok(brief.includes(`Pull requests: ${pullRequest}`));
  assert.ok(answerMs >= delayMs, 'git should have been started slowly');
  assert.ok(worstBlockMs < 250, `the event loop blocked for ${Math.round(worstBlockMs)} ms`);
} finally {
  await transport.close();
  await app.cleanup();
}
