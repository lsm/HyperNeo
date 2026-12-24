import assert from 'node:assert/strict';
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
mkdirSync(join(run, 'data'), { recursive: true });
writeFileSync(
  join(run, 'home/.gitconfig'),
  '[user]\n name = Synthetic\n email = synthetic@example.invalid\n[commit]\n gpgsign = false\n'
);

const slowStart = join(run, 'slow-start.ts');
writeFileSync(
  slowStart,
  `const start = Bun.spawn;
let held = false;
Bun.spawn = (command, ...rest) => {
  if (!held && Array.isArray(command) && command[0] === 'git' && command[1] === '--version') {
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
type Init = { ok: boolean; path?: string; reason?: string };
type Reply = Init & { value?: Init };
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
  const pending = hub
    .request<Reply>('operation.invoke', { name: 'neo.home.init', input: {} })
    .finally(() => (settled = true));
  while (!settled) {
    await hub.request('system.health', {});
    healthReplies++;
    await new Promise((done) => setTimeout(done, 20));
  }
  const reply = await pending;
  const answerMs = performance.now() - started;
  clearInterval(timer);
  console.log(
    JSON.stringify({
      startDelayMs: delayMs,
      answerMs: Math.round(answerMs),
      worstBlockMs: Math.round(worstBlockMs),
      healthReplies,
    })
  );
  const home = reply.value ?? reply;
  assert.equal(home.ok, true, JSON.stringify(reply));
  assert.ok(home.path?.startsWith(run) && existsSync(join(home.path, '.git')));
  assert.ok(answerMs >= delayMs, 'git should have been started slowly');
  assert.ok(worstBlockMs < 250, `the event loop blocked for ${Math.round(worstBlockMs)} ms`);
} finally {
  await transport.close();
  await app.cleanup();
}
