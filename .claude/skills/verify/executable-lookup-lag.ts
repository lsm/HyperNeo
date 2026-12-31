import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { mock } from 'bun:test';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));

const claude = join(run, 'bin', 'claude');
fs.writeFileSync(
  claude,
  `#!/bin/sh
case "$1" in
  auth) echo '{"loggedIn":false}' ;;
  agents) echo '[]' ;;
  *) echo 2.1.0 ;;
esac
`,
  { mode: 0o700 }
);

const delayMs = 1200;
let held: string | undefined;
let counts = { sync: 0, async: 0 };
let started = Promise.withResolvers<void>();
function hit(path: unknown, kind: keyof typeof counts) {
  if (!held || path !== held) return false;
  held = undefined;
  counts[kind]++;
  started.resolve();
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

  async function measure<T>(name: string, input: Record<string, unknown>) {
    held = claude;
    counts = { sync: 0, async: 0 };
    started = Promise.withResolvers<void>();
    let longestTickMs = 0;
    let last = performance.now();
    const ticker = setInterval(() => {
      const now = performance.now();
      longestTickMs = Math.max(longestTickMs, now - last);
      last = now;
    }, 10);
    try {
      const pending = hub.request<T>('operation.invoke', { name, input });
      await Promise.race([
        started.promise,
        pending.then((reply) => {
          throw new Error(`${name} did not look for the client: ${JSON.stringify(reply)}`);
        }),
      ]);
      const health = await hub.request<{ status: string }>('system.health', {});
      assert.equal(health.status, 'ok');
      const result = await pending;
      await Bun.sleep(20);
      return { result, proof: { name, delayMs, longestTickMs, ...counts } };
    } finally {
      clearInterval(ticker);
    }
  }

  const health = await measure('work.health', { action: 'check' });
  assert.match(JSON.stringify(health.result), /"cli":"2\.1\.0"/);
  const usage = await measure('work.adapters', { usage: true });
  assert.match(JSON.stringify(usage.result), /claude-code/);

  const proof = [health.proof, usage.proof];
  console.log(JSON.stringify(proof));
  for (const row of proof) {
    assert.equal(row.sync, 0, `${row.name} still looks for the client synchronously`);
    assert.equal(row.async, 1);
    assert.ok(row.longestTickMs < 600, `${row.name} blocked the event loop`);
  }
} finally {
  await transport.close();
  await app.cleanup();
}
