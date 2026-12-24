import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { PlaceGroup } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
const searches = 20;
const rounds = 5;
const folders = 2_400;
const transcripts = 19_200;
const desktopSessions = 1_900;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));

const folder = (n: number) => `/synthetic/work/place-${n % folders}`;
const desktop = join(
  run,
  'home/Library/Application Support/Claude/claude-code-sessions/account/scope'
);
mkdirSync(desktop, { recursive: true });
for (let n = 0; n < desktopSessions; n++)
  writeFileSync(
    join(desktop, `local_${n}.json`),
    JSON.stringify({
      sessionId: `local_${n}`,
      cliSessionId: `desktop-${n}`,
      cwd: folder(n),
      title: `Desktop session ${n}`,
      isArchived: n >= searches,
      lastActivityAt: 1_000 + n,
    })
  );
for (let n = 0; n < transcripts; n++) {
  const project = join(run, 'home/.claude/projects', `place-${n % folders}`);
  if (n < folders) mkdirSync(project, { recursive: true });
  writeFileSync(
    join(project, `cli-${n}.jsonl`),
    `${JSON.stringify({ type: 'user', sessionId: `cli-${n}`, cwd: folder(n) })}\n`
  );
}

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
  const find = (n: number) =>
    hub.request<{ places: PlaceGroup[]; unreachable: unknown[] }>('operation.invoke', {
      name: 'work.find',
      input: {
        adapters: ['claude-code', 'claude-desktop'],
        folder: folder(n),
        localOnly: true,
        limit: 50,
      },
    });
  await find(0);
  const cpu: number[] = [];
  const blocks: number[] = [];
  for (let round = 0; round < rounds; round++) {
    let last = performance.now();
    let worst = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      worst = Math.max(worst, now - last - 5);
      last = now;
    }, 5);
    const before = process.threadCpuUsage();
    const found = await Promise.all(Array.from({ length: searches }, (_, n) => find(n)));
    const used = process.threadCpuUsage(before);
    await new Promise((done) => setTimeout(done, 50));
    clearInterval(timer);
    cpu.push(Math.round((used.user + used.system) / 1000));
    blocks.push(Math.round(worst));
    for (const [n, result] of found.entries()) {
      assert.deepEqual(result.unreachable, []);
      assert.deepEqual(
        result.places.map((place) => place.place.folder),
        [folder(n)]
      );
      assert.deepEqual(result.places[0].adapters, ['claude-code', 'claude-desktop']);
      assert.deepEqual(
        result.places[0].work.map((work) => work.title),
        [`Desktop session ${n}`]
      );
    }
  }
  const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(rounds / 2)];
  console.log(
    JSON.stringify({ searches, transcripts, desktopSessions, mainThreadCpuMs: cpu, blocks })
  );
  assert.ok(median(cpu) < 100, `${searches} searches used ${median(cpu)} ms of the main thread`);
} finally {
  await transport.close();
  await app.cleanup();
}
