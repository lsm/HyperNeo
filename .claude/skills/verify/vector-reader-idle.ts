import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { WorkerAgentMemoryEmbedder } from '../../../packages/daemon/src/storage/repositories/agent-memory-worker-embedder.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const workspace = join(run, 'workspace');
mkdirSync(workspace, { recursive: true });
mkdirSync(join(run, 'evidence'), { recursive: true });
for (const name of ['security', 'gh', 'open', 'ps'])
  writeFileSync(join(run, 'bin', name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

const nativeWorker = globalThis.Worker;
const nativeFetch = globalThis.fetch;
const warm = WorkerAgentMemoryEmbedder.prototype.warm;
WorkerAgentMemoryEmbedder.prototype.warm = () => {};
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'object' && 'url' in input ? input.url : input);
  assert.equal(url.hostname, '127.0.0.1');
  return nativeFetch(input, init);
}) as typeof fetch;

type WorkerTrace = { id: number; start: number; terminated?: number };
type ReaderRequest = { workerId: number; kind: 'vector' | 'card'; at: number };
const workers: WorkerTrace[] = [];
const readerRequests: ReaderRequest[] = [];
globalThis.Worker = function (url: string | URL, options?: WorkerOptions) {
  const worker = new nativeWorker(url, options);
  if (!String(url).endsWith('/sdk-status-worker.ts')) return worker;
  const trace: WorkerTrace = { id: workers.length + 1, start: performance.now() };
  workers.push(trace);
  const post = worker.postMessage.bind(worker);
  worker.postMessage = (...args: Parameters<Worker['postMessage']>) => {
    const input = args[0]?.args;
    const kind = input?.turnVectors ? 'vector' : input?.cardQuery ? 'card' : undefined;
    if (kind) readerRequests.push({ workerId: trace.id, kind, at: performance.now() });
    return post(...args);
  };
  const terminate = worker.terminate.bind(worker);
  worker.terminate = () => {
    trace.terminated ??= performance.now();
    return terminate();
  };
  return worker;
} as unknown as typeof Worker;

let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let ws: WebSocketClientTransport | undefined;
let result: Record<string, unknown> | undefined;
try {
  app = await createDaemonApp({
    config: {
      ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db'), workspaceRoot: workspace }),
      disableGoalProcessing: true,
    },
    verbose: false,
  });
  await app.jobProcessor.stop();
  const db = app.db;
  db.getDatabase().prepare(`INSERT INTO neo_matters(id,session_id,title,request,created_at,updated_at)
    VALUES ('idle-test-card','idle-test-conversation','Synthetic juniper evidence','Check the search result',1,1)`).run();
  ws = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
    createSocket: url => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
  });
  const hub = new MessageHub({ defaultSessionId: 'global', timeout: 10_000 });
  hub.registerTransport(ws);
  await ws.initialize();

  async function vector() {
    const start = performance.now();
    assert.deepEqual(await db.readPendingTurnsAsync('synthetic-idle-test', 768, 5), []);
    assert.equal(await db.countPendingTurnsAsync('synthetic-idle-test', 768), 0);
    const latest = readerRequests.at(-1);
    assert.equal(latest?.kind, 'vector');
    return { workerId: latest.workerId, durationMs: performance.now() - start };
  }

  async function card() {
    const start = performance.now();
    const reply = await hub.request<{ok: boolean; results: {matterId?: string}[]}>('operation.invoke', {
      name: 'neo.matter.search', input: { query: 'juniper' },
    });
    assert(reply.ok);
    assert(reply.results.some(hit => hit.matterId === 'idle-test-card'));
    const latest = readerRequests.at(-1);
    assert.equal(latest?.kind, 'card');
    return { workerId: latest.workerId, durationMs: performance.now() - start };
  }

  const first = await vector();
  await Bun.sleep(17_000);
  const vectorWorker = workers.find(item => item.id === first.workerId)!;
  assert.notEqual(vectorWorker.terminated, undefined, 'Maintenance-only work kept the search reader resident');
  const second = await vector();
  assert.notEqual(second.workerId, first.workerId, 'The next vector read must reopen the worker');

  const firstSearch = await card();
  assert.equal(firstSearch.workerId, second.workerId);
  await Bun.sleep(8_000);
  const third = await vector();
  assert.equal(third.workerId, firstSearch.workerId);
  await Bun.sleep(17_000);
  const secondSearch = await card();
  assert.equal(secondSearch.workerId, firstSearch.workerId,
    'Periodic vector work must not shorten a recent interactive search lifetime');
  result = {
    vectorOnlyRetirementMs: vectorWorker.terminated! - vectorWorker.start,
    first, second, firstSearch, third, secondSearch,
  };
  console.log(JSON.stringify(result));
} finally {
  await ws?.close();
  await app?.cleanup();
  globalThis.Worker = nativeWorker;
  globalThis.fetch = nativeFetch;
  WorkerAgentMemoryEmbedder.prototype.warm = warm;
  writeFileSync(join(run, 'evidence/vector-idle-lifecycle.json'), JSON.stringify({ result, workers, readerRequests }, null, 2));
}
