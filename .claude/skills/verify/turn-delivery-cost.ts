import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { codingTurnPrReads } from '../../../packages/daemon/src/lib/neo/packs/coding/turn-prs.ts';
import { recordWorkTurns } from "../../../packages/daemon/src/storage/repositories/work-turn-repository.ts";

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
  const db = app.db.getDatabase();
  const ref = { adapter: 'hyperneo', id: 'worker' };
  const url = 'https://github.com/synthetic/app/pull/1';
  const insert = db.prepare(`INSERT INTO work_delivery_inputs
    (id, todo_id, origin_session_id, target, message, accepted_at, deadline_at, outcome)
    VALUES (?, 'task', 'neo', ?, ?, 1, 2, ?)`);
  const message = '\u4e00'.repeat(22000);
  db.transaction(() => {
    for (let i = 0; i < 8000; i++) {
      insert.run(String(i), JSON.stringify({ref}), message, JSON.stringify({ref, receipt:{ inputId: String(i) }}));
    }
  })();
  await gateway.run(recordWorkTurns, {ref, turns: [{
    id: 'turn', startedAt: 2, endedAt: 3, ended: 'success', inputs: ['7999'],
    urls: [url], finalUrls: [url], complete: true, cursor: '{}'
  }]});
  await snapshot();
  const start = performance.now();
  let last = start;
  let maxGapMs = 0;
  const tick = () => {
    const now = performance.now();
    maxGapMs = Math.max(maxGapMs, now - last);
    last = now;
  };
  const timer = setInterval(tick, 10);
  timer.unref();
  const pending = gateway.call(codingTurnPrReads, 'mentions', [url]);
  const page = timed(snapshot());
  const result = await pending;
  const mentionsMs = performance.now() - start;
  const snapshotMs = await page;
  assert.equal(result.turns.length, 1);
  assert.deepEqual(Object.values(result.todos)[0].keys['7999'], ['task']);
  const ownStart = performance.now();
  const own = await gateway.call(codingTurnPrReads, 'own', 'task');
  const ownMs = performance.now() - ownStart;
  assert.deepEqual(own.map(turn => turn.id), ['turn']);
  clearInterval(timer);
  tick();
  Object.assign(report, { mentionsMs, ownMs, snapshotMs, maxGapMs });
  console.log('timings', JSON.stringify(report));
  assert(maxGapMs < 1000);
  assert(Math.max(mentionsMs, ownMs) < 250);
} finally {
  socket?.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/turn-delivery-cost.json'), JSON.stringify(report, null, 2));
}
