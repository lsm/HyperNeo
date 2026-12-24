import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { PlaceGroup } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
const delayMs = 1_350;
const records = 2_000;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));

const sessions = join(
  run,
  'home/Library/Application Support/Claude/claude-code-sessions/account/scope'
);
mkdirSync(sessions, { recursive: true });
for (let n = 0; n < records; n++)
  writeFileSync(
    join(sessions, `local_${n}.json`),
    JSON.stringify({
      sessionId: `local_${n}`,
      cliSessionId: `cli-${n}`,
      cwd: join(run, `projects/p${n % 40}`),
      title: `Synthetic chat ${n}`,
      isArchived: n > 0,
      lastActivityAt: 1_000 + n,
    })
  );
const live = JSON.stringify([{ sessionId: 'cli-0', pid: process.pid, status: 'busy', name: 'synthetic' }]);
writeFileSync(join(run, 'bin/claude'), `#!/bin/sh\necho '${live}'\n`, { mode: 0o755 });

const slowStart = join(run, 'slow-start.ts');
writeFileSync(
  slowStart,
  `const start = Bun.spawn;
Bun.spawn = (command, ...rest) => {
  if (Array.isArray(command) && command[0] === 'claude')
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
  await find();
  await new Promise((done) => setTimeout(done, 5_500));
  let last = performance.now();
  let worstBlockMs = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    worstBlockMs = Math.max(worstBlockMs, now - last - 5);
    last = now;
  }, 5);
  const health: number[] = [];
  let found: Awaited<ReturnType<typeof find>> | undefined;
  const pending = find().then((result) => (found = result));
  const until = performance.now() + delayMs + 500;
  while (performance.now() < until) {
    const at = performance.now();
    await hub.request('system.health', {});
    health.push(performance.now() - at);
    await new Promise((done) => setTimeout(done, 20));
  }
  await pending;
  clearInterval(timer);
  console.log(
    JSON.stringify({
      startDelayMs: delayMs,
      worstBlockMs: Math.round(worstBlockMs),
      slowestHealthMs: Math.round(Math.max(...health)),
      healthReplies: health.length,
    })
  );
  assert.deepEqual(found!.unreachable, []);
  assert.equal(found!.places.flatMap((place) => place.work)[0]?.status, 'running');
  assert.ok(worstBlockMs < 250, `the event loop blocked for ${Math.round(worstBlockMs)} ms`);
} finally {
  await transport.close();
  await app.cleanup();
}
