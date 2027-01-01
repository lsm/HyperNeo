import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { codingTurnPrReads } from '../../../packages/daemon/src/lib/neo/packs/coding/turn-prs.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import type { DbGatewayRequest } from '../../../packages/daemon/src/storage/db-gateway/db-gateway.ts';

const run = process.argv.at(-1)!;
const headless = process.argv.includes('--headless');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const output = join(run, 'evidence');
const bin = join(run, 'bin');
mkdirSync(output, { recursive: true });
mkdirSync(bin, { recursive: true });
for (const command of ['security', 'gh', 'open']) {
  writeFileSync(join(bin, command), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
}
writeFileSync(join(bin, 'claude'), '#!/bin/sh\nprintf "[]\\n"\n', { mode: 0o700 });

const app = await createDaemonApp({
  config: getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data', 'daemon.db') }),
  standalone: true,
  verbose: false,
});
const foreground = Promise.withResolvers<Worker>();
const paused = Promise.withResolvers<{ reader: Worker; lane: string; release: () => void }>();
const original = Worker.prototype.postMessage;
const target = 'https://github.com/example/synthetic/pull/11';
Worker.prototype.postMessage = new Proxy(original, {
  apply(post, worker: Worker, args: [DbGatewayRequest]) {
    const [request] = args;
    if (request?.op === 'coding.turnPrReads' && JSON.stringify(request.args).includes(target)) {
      paused.resolve({ reader: worker, lane: request.lane, release: () => Reflect.apply(post, worker, args) });
      return;
    }
    if (request?.op === 'sessions.list.read') foreground.resolve(worker);
    return Reflect.apply(post, worker, args);
  },
});

let pending: Promise<unknown> | undefined;
let release: (() => void) | undefined;
let socket: WebSocket | undefined;
const bounded = <T>(promise: Promise<T>, label: string, ms = 5000) =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label + ' timed out')), ms);
    void promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); }
    );
  });
try {
  assert.notEqual(app.server.port, 8399);
  assert((await fetch(`http://127.0.0.1:${app.server.port}/`)).ok);
  if (headless) await new Promise((resolve) => setTimeout(resolve, 20_000));
  pending = app.db.gateway.call(codingTurnPrReads, 'mentions', [target]);
  const held = await bounded(paused.promise, 'Pause a real boot read');
  release = held.release;
  assert.equal(held.lane, headless ? 'background' : 'read');

  socket = createLocalSocket(
    `ws://127.0.0.1:${app.server.port}/ws`,
    join(run, 'data', 'local-rpc.credential')
  );
  await bounded(new Promise<void>((resolve, reject) => {
    socket!.onopen = () => resolve();
    socket!.onerror = () => reject(new Error('First foreground connection failed'));
  }), 'Authenticate the first client');

  const id = crypto.randomUUID();
  const firstReadStarted = performance.now();
  const result = await bounded(new Promise<{ sessions: unknown[] }>((resolve, reject) => {
    socket!.onmessage = (event) => {
      const reply = JSON.parse(String(event.data));
      if ((reply.requestId ?? reply.id) !== id) return;
      if (reply.error) reject(new Error(String(reply.error)));
      else resolve(reply.data);
    };
    socket!.send(JSON.stringify({
      id, type: 'REQ', sessionId: 'global', method: 'session.list', data: {},
      timestamp: new Date().toISOString(), version: '1.0.0',
    }));
  }), 'Read the first session list while the boot reader is held', 500);
  const listMs = performance.now() - firstReadStarted;
  assert(Array.isArray(result.sessions));
  assert.notEqual(await bounded(foreground.promise, 'Find the first foreground worker'), held.reader);

  const resume = release;
  release = undefined;
  resume();
  await bounded(pending, 'Drain the original boot read');
  const evidence = {
    headless,
    heldReaderLane: held.lane,
    finishedBeforeOriginalReadReleased: true,
    listMs,
    sessions: result.sessions.length,
  };
  writeFileSync(join(output, 'boot-reader-handoff.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
} finally {
  release?.();
  socket?.close();
  if (pending) await bounded(pending, 'Finish held read during cleanup').catch(() => {});
  Worker.prototype.postMessage = original;
  await app.cleanup();
}
