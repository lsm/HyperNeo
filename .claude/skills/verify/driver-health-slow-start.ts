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
mkdirSync(join(run, 'home/Applications/Claude.app/Contents'), { recursive: true });
writeFileSync(join(run, 'home/Applications/Claude.app/Contents/Info.plist'), 'synthetic');
for (const [name, output] of [
  ['plutil', '1.2.3'],
  ['claude', '2.1.0 (Synthetic)'],
  ['copilot', '0.9.1'],
])
  writeFileSync(join(run, 'bin', name), `#!/bin/sh\necho '${output}'\n`, { mode: 0o700 });

const heldMarker = (name: string) => join(run, `held-${name}`);
const slowStart = join(run, 'slow-start.ts');
writeFileSync(
  slowStart,
  `import { existsSync, writeFileSync } from 'node:fs';
const start = Bun.spawn;
Bun.spawn = (command, ...rest) => {
  const args = Array.isArray(command) ? command : (command?.cmd ?? []);
  const name = args.includes('CFBundleShortVersionString') ? 'plutil'
    : args.at(-1) === '--version' && /(^|\\/)claude$/.test(args[0]) ? 'claude' : '';
  const marker = ${JSON.stringify(run)} + '/held-' + name;
  if (name && !existsSync(marker)) {
    writeFileSync(marker, '');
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
type Health = Record<string, { clientVersions?: Record<string, string> }>;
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
    .request<{ ok: boolean; health: Health }>('operation.invoke', {
      name: 'work.health',
      input: { action: 'check' },
    })
    .finally(() => (settled = true));
  while (!settled) {
    await hub.request('system.health', {});
    healthReplies++;
    await new Promise((done) => setTimeout(done, 20));
  }
  const reply = await pending;
  clearInterval(timer);
  const versions = Object.fromEntries(
    Object.entries(reply.health).map(([id, health]) => [id, health.clientVersions])
  );
  console.log(
    JSON.stringify({
      startDelayMs: delayMs,
      answerMs: Math.round(performance.now() - started),
      worstBlockMs: Math.round(worstBlockMs),
      healthReplies,
      versions,
    })
  );
  assert.ok(existsSync(heldMarker('plutil')) && existsSync(heldMarker('claude')));
  assert.deepEqual(versions['claude-desktop'], { desktop: '1.2.3' });
  assert.deepEqual(versions['claude-code'], { cli: '2.1.0' });
  assert.equal(versions['copilot-cli']?.cli, '0.9.1');
  assert.ok(worstBlockMs < 250, `the event loop blocked for ${Math.round(worstBlockMs)} ms`);
} finally {
  await transport.close();
  await app.cleanup();
}
