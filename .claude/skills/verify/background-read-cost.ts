import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { codingTurnPrReads } from '../../../packages/daemon/src/lib/neo/packs/coding/turn-prs.ts';
import { workStartedSessionReads } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
const app = await createDaemonApp({ config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false });
const report: Record<string, unknown> = {};
let socket: WebSocket | undefined;
const timed = async (work: Promise<unknown>) => {
  const started = performance.now();
  await work;
  return Math.round((performance.now() - started) * 10) / 10;
};
try {
  assert.notEqual(app.server.port, 8399);
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const ws = (socket = new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`, { headers: { authorization: `Bearer ${await readLocalCredential()}` } } as never));
  await new Promise<void>((done, fail) => { ws.onopen = () => done(); ws.onerror = () => fail(new Error('RPC connect failed')); });
  const snapshot = () => new Promise<unknown>((done, fail) => {
    const id = crypto.randomUUID();
    const timeout = setTimeout(() => fail(new Error('Request timeout')), 10_000);
    ws.onmessage = (event) => {
      const reply = JSON.parse(String(event.data));
      if (reply.id !== id && reply.requestId !== id) return;
      clearTimeout(timeout);
      if (reply.error) fail(new Error(JSON.stringify(reply.error)));
      else done(reply.data);
    };
    ws.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method: 'operation.invoke', data: { name: 'neo.snapshot', input: {} }, timestamp: new Date().toISOString(), version: '1.0.0' }));
  });
  const { gateway } = app.db;
  const slow = (size: number) => timed(gateway.call(codingTurnPrReads, 'mentions', Array(size).fill('https://github.com/synthetic/app/pull/1')));
  const checked = () => timed(gateway.call(workStartedSessionReads, 'trustedWorker', { adapter: 'hyperneo', id: 'none' }));
  await snapshot();
  report.idle = { snapshotMs: await timed(snapshot()), accessCheckMs: await checked() };
  let size = 50_000;
  while ((await slow(size)) < 1500) size *= 2;
  const background = slow(size);
  const [snapshotMs, accessCheckMs] = await Promise.all([timed(snapshot()), checked()]);
  report.during = { snapshotMs, accessCheckMs, backgroundMs: await background };
  console.log(JSON.stringify(report));
  assert(snapshotMs < 500, 'the Neo page must not wait for a background read');
  assert(accessCheckMs < 500, 'an access check must not wait for a background read');
  console.log('PASS: requests finished while a background read was still running');
} finally {
  socket?.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/background-read-cost.json'), JSON.stringify(report, null, 2));
}
