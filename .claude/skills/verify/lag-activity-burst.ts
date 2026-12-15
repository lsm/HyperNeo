import { spyOn } from 'bun:test';
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { runLagPhase } from '../../../packages/daemon/src/lib/event-loop-activity.ts';
import { startDaemonLagDiagnostics } from '../../../packages/daemon/src/lib/event-loop-lag.ts';
import { subscribeToStructuredLogs } from '../../../packages/daemon/src/lib/logger.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

import * as feed from '../../../packages/daemon/src/lib/drivers/work-feed.ts';
import { runClaudeFeed } from '../../../packages/daemon/src/lib/drivers/claude-feed.ts';

const resumed = process.argv.includes('--resumed');
const overflow = resumed || process.argv.includes('--overflow');
const run = resolve(process.argv.at(-1)!);
assert(process.argv[2] && process.env.NODE_ENV === 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')), 'fresh synthetic database required');
mkdirSync(join(run, 'home'), { recursive: true });
mkdirSync(join(run, 'data'), { recursive: true });
const app = await createDaemonApp({
  config: getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
const reports: Record<string, unknown>[] = [];
const unsubscribe = subscribeToStructuredLogs((event) => {
  if (event.message === 'event_loop.lag_activity') reports.push(event.metadata);
});
const warnings: string[] = [];
const stop = startDaemonLagDiagnostics(app.messageHub, (line) => warnings.push(line));
let ws: WebSocket | undefined;
try {
  await new Promise((done) => setTimeout(done, 300));
  runLagPhase('unrelated:synthetic:startup', () => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1350);
  });
  await new Promise((done) => setTimeout(done, 300));
  app.messageHub.onRequest('verify.activityBurst', async () => {
    if (resumed) {
      const root = join(run, 'feed');
      mkdirSync(root);
      const list = feed.listFeedFilesAsync;
      const pending = feed.pendingFeedPaths;
      const listing = spyOn(feed, 'listFeedFilesAsync').mockImplementation(async (...args) => {
        await new Promise((done) => setTimeout(done, 1600));
        return list(...args);
      });
      const paths = spyOn(feed, 'pendingFeedPaths').mockImplementation((...args) => {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1350);
        return pending(...args);
      });
      try {
        await runClaudeFeed(app.jobQueue, app.db.getDatabase(), root, Date.now());
        assert.equal(paths.mock.calls.length, 1);
      } finally {
        paths.mockRestore();
        listing.mockRestore();
      }
    } else runLagPhase('scanner:synthetic:blocked', () => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1350);
    });
    for (let i = 0; i < (overflow ? 300 : 138); i++) runLagPhase('scanner:worktree:metadata', () => {});
    return { accepted: true };
  });
  assert(app.server && app.server.port !== 8399);
  ws = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`, join(run, 'data/local-rpc.credential'));
  const id = crypto.randomUUID();
  const reply = await new Promise<unknown>((done, fail) => {
    const timeout = setTimeout(() => fail(new Error('RPC timeout')), 10_000);
    ws!.onopen = () =>
      ws!.send(
        JSON.stringify({
          id,
          type: 'REQ',
          method: 'verify.activityBurst',
          data: { text: 'PRIVATE_SYNTHETIC_BODY' },
          sessionId: 'global',
          version: '1.0.0',
          timestamp: new Date().toISOString(),
        })
      );
    ws!.onmessage = (event) => {
      const message = JSON.parse(event.data.toString());
      if (message.requestId !== id) return;
      clearTimeout(timeout);
      done(message.data);
    };
    ws!.onerror = () => {
      clearTimeout(timeout);
      fail(new Error('WebSocket failed'));
    };
  });
  assert.deepEqual(reply, { accepted: true });
  await new Promise((done) => setTimeout(done, 300));
  const report = reports.find((entry) =>
    overflow
      ? Number(entry.droppedActivities) > 0
      : (entry.activities as { name: string }[]).some(
          (phase) => phase.name === 'scanner:synthetic:blocked'
        )
  );
  assert(report, 'blocked RPC must emit diagnostic');
  assert(Number(report.lagMs) >= 1000);
  writeFileSync(
    join(run, 'observed.json'),
    JSON.stringify(
      {
        surface: 'isolated daemon WebSocket RPC and production diagnostic attachment',
        modeledWaitMs: 1350,
        syntheticOnly: true,
        runtime: process.versions,
        report,
      },
      null,
      2
    )
  );
  const entries = report.activities as { name: string; kind: string; durationMs?: number }[];
  const phase = report.longestSyncPhase as { name: string; durationMs: number } | undefined;
  console.log(JSON.stringify({ lagMs: report.lagMs, dropped: report.droppedActivities, phase }));
  const expected = resumed ? 'feed:claude:pending' : 'scanner:synthetic:blocked';
  const retained = entries.some(
    (entry) =>
      entry.name === expected &&
      entry.kind === 'end' &&
      Number(entry.durationMs) >= 1000
  );
  assert.equal(retained, !overflow);
  if (!overflow) assert.equal(report.droppedActivities, 0);
  assert.equal(phase?.name, expected);
  if (resumed) assert(phase.durationMs < 2500);
  assert(phase.durationMs >= 1000);
  assert(warnings.includes(`[Daemon] Event loop blocked for ${Math.round(Number(report.lagMs))}ms`));
  assert(!warnings.some((line) => line.includes('PRIVATE_SYNTHETIC_BODY')));
  assert(!JSON.stringify(report).includes('PRIVATE_SYNTHETIC_BODY'));
  process.stdout.write(`Retained early blocking phase: ${join(run, 'observed.json')}\n`);
} finally {
  ws?.close();
  stop();
  unsubscribe();
  await app.cleanup();
}
