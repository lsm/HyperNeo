import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { workStartedSessionWrites } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';
import {
  outputs,
  prepareWorkerOutputs,
  receipt,
} from '../../../packages/daemon/src/lib/work-cleanup/output-ownership.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
process.env.HYPERNEO_WORKER_ROOT = join(run, 'workers');
mkdirSync(join(run, 'workers'));
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
await app.jobProcessor.stop();
try {
  const archivedAt = new Date().toISOString();
  const areas: string[] = [];
  for (const id of ['a-receipt-blocked', 'b-receipt-next']) {
    const folder = join(run, id);
    mkdirSync(folder);
    const [builds] = outputs(folder);
    await prepareWorkerOutputs(folder);
    areas.push(builds);
    writeFileSync(join(builds, 'compiler.o'), 'fixture compiled object');
    await app.db.createSession({
      id,
      title: id,
      workspacePath: folder,
      createdAt: archivedAt,
      lastActiveAt: archivedAt,
      status: 'archived',
      archivedAt,
      config: { queryMode: 'manual' },
      metadata: {
        workerResourcesReleasedAt: archivedAt,
        messageCount: 0,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalCost: 0,
        toolCallCount: 0,
      },
    });
    await app.db.gateway.call(
      workStartedSessionWrites,
      'recordStarted',
      { adapter: 'hyperneo', id },
      folder,
      {
        startedBy: 'fixture',
        machine: hostname(),
        folder,
        harness: 'hyperneo',
      }
    );
  }
  const [blocked, next] = areas as [string, string];
  const bad = receipt(blocked);
  const saved = join(run, 'saved-receipt');
  renameSync(bad, saved);
  execFileSync('mkfifo', [bad]);
  const sweep = async () => {
    const ws = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`);
    try {
      const start = performance.now();
      const reply = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const id = crypto.randomUUID();
        const timer = setTimeout(() => reject(new Error('cleanup RPC timed out')), 8_000);
        ws.onopen = () =>
          ws.send(
            JSON.stringify({
              id,
              type: 'REQ',
              sessionId: 'global',
              method: 'operation.invoke',
              data: { name: 'work.cleanup.sweep', input: {} },
              timestamp: new Date().toISOString(),
              version: '1.0.0',
            })
          );
        ws.onmessage = (event) => {
          const message = JSON.parse(String(event.data));
          if (message.id !== id && message.requestId !== id) return;
          clearTimeout(timer);
          resolve(message);
        };
      });
      assert(!reply.error, JSON.stringify(reply));
      return Math.round(performance.now() - start);
    } finally {
      ws.close();
    }
  };
  const initialMs = await sweep();
  assert(existsSync(join(blocked, 'compiler.o')));
  assert(!existsSync(next));
  unlinkSync(bad);
  renameSync(saved, bad);
  const retryMs = await sweep();
  assert(!existsSync(blocked));
  console.log(
    JSON.stringify({
      invalidReceiptKept: true,
      siblingReclaimed: 1,
      repairedReceiptReclaimed: 1,
      initialMs,
      retryMs,
    })
  );
} finally {
  await app.cleanup();
}
