import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { heapStats } from 'bun:jsc';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const run = process.argv.at(-1)!;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const clients = 12;
const workspace = join(run, 'workspace');
const codexHome = join(run, 'home/.codex');
for (const path of [workspace, codexHome, join(run, 'evidence')])
  mkdirSync(path, { recursive: true });

const state = new Database(join(codexHome, 'state_5.sqlite'));
state.exec(`CREATE TABLE threads (id TEXT, name TEXT, title TEXT, first_user_message TEXT,
  cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT);
  CREATE TABLE projects (id TEXT, name TEXT);
  CREATE TABLE project_roots (project_id TEXT, path TEXT);`);
const thread = state.prepare("INSERT INTO threads VALUES (?,?,'','',?,'desktop',0,1000,?)");
const output = JSON.stringify({
  type: 'response_item', payload: { type: 'function_call_output', output: 'synthetic line '.repeat(128) },
}) + '\n';
for (let i = 0; i < clients; i++) {
  const id = 'synthetic-thread-' + i;
  const path = join(run, id + '.jsonl');
  const timestamp = new Date().toISOString();
  const end = JSON.stringify({
    type: 'event_msg', timestamp,
    payload: { type: 'task_complete', turn_id: 'turn-' + i, last_agent_message: 'Reply ' + i },
  });
  writeFileSync(path, output.repeat(Math.ceil(4 * 1024 * 1024 / output.length)) + end + '\n');
  thread.run(id, 'Fixture ' + i, workspace, path);
}
state.close();

const dbPath = join(run, 'data/daemon.db');
const app = await createDaemonApp({
  config: { ...getConfig({ host: '127.0.0.1', port: 0, dbPath, workspaceRoot: workspace }),
    disableWorktrees: true, disableGoalProcessing: true },
  verbose: false,
});
const hub = new MessageHub({ defaultSessionId: 'global', timeout: 15000 });
const socket = new WebSocketClientTransport({
  url: 'ws://127.0.0.1:' + app.server.port + '/ws',
  autoReconnect: false,
  createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
});
hub.registerTransport(socket);
const samples: Record<string, unknown>[] = [];
const timings: { phase: string; searchMs: number }[] = [];
const counts = { searchRuns: 0, semanticMatches: 0, status: 0, pages: 0, health: 0 };

async function sample(phase: string) {
  const measure = Bun.spawn(['/usr/bin/footprint', '-p', String(process.pid), '--noCategories'],
    { stdout: 'pipe', stderr: 'inherit' });
  const output = await new Response(measure.stdout).text();
  assert.equal(await measure.exited, 0);
  const footprintMiB = Number(output.match(/Footprint: (\d+) MB/)?.[1]);
  assert(Number.isFinite(footprintMiB));
  const heap = process.memoryUsage(), allocator = heapStats().mimalloc;
  const row = { phase, footprintMiB, jsHeapMiB: Math.round(heap.heapUsed / 1048576),
    externalMiB: Math.round(heap.external / 1048576),
    allocatorMiB: Math.round(allocator.committed.current / 1048576) };
  samples.push(row);
  console.log(JSON.stringify(row));
}

try {
  await socket.initialize();
  const { sessionId } = await hub.request<{ sessionId: string }>('session.create', {
    title: 'Synthetic history', workspacePath: workspace,
    config: { provider: 'anthropic', model: 'sonnet', thinkingLevel: 'off', queryMode: 'manual' },
  });
  const raw = app.db.getDatabase();
  const model = 'synthetic-fixture-vector';
  const vector = new Float32Array(768);
  vector[0] = 1;
  const bytes = new Uint8Array(vector.buffer);
  const insert = raw.prepare(`INSERT INTO message_search_content
    (kind,source_id,message_id,session_id,message_type,title,body,timestamp)
    VALUES (?,?,?,?,'assistant','Fixture','Retained synthetic history',?)`);
  const save = raw.prepare(`INSERT INTO message_search_vectors
    (content_id,model,dimensions,embedding,embedded_at) VALUES (?,?,?,?,1)`);
  const kinds = ['codex', 'claude'] as const;
  raw.transaction(() => {
    for (const kind of kinds) {
      for (let i = 0; i < 10000; i++) {
        const id = kind + '-' + i;
        const saved = insert.run(kind, id, id, kind + '-session-' + i % 20, i);
        save.run(saved.lastInsertRowid, model, vector.length, bytes);
      }
    }
  })();

  async function search(phase: string) {
    const started = performance.now();
    const results = await Promise.all(kinds.map((kind) =>
      app.db.searchWorkChatsAsync('unmatched test words', 20, { model, vector }, [kind])
    ));
    results.forEach((matches, i) => {
      assert.equal(matches.length, 20);
      assert(matches.every((row) => row.kind === kinds[i] && row.snippets[0]?.match === 'semantic'));
      counts.semanticMatches += matches.length;
    });
    counts.searchRuns++;
    const row = { phase, searchMs: Math.round((performance.now() - started) * 10) / 10 };
    timings.push(row);
    console.log(JSON.stringify(row));
  }
  async function status() {
    await Promise.all(Array.from({ length: clients }, async (_, i) => {
      const result = await hub.request<{
        ok: boolean; value?: { turnEnds?: { message: string }[] };
      }>('operation.invoke', {
        name: 'work.status', input: { ref: { adapter: 'codex-desktop', id: 'synthetic-thread-' + i } },
      });
      assert(result.ok, JSON.stringify(result));
      assert.equal(result.value?.turnEnds?.at(-1)?.message, 'Reply ' + i);
      counts.status++;
    }));
  }
  async function pageAndHealth() {
    const response = await hub.request<{ sdkMessages: unknown[] }>('message.sdkMessages', {
      sessionId, limit: 20,
    });
    assert(Array.isArray(response.sdkMessages));
    counts.pages++;
    assert.equal((await hub.request<{ status: string }>('system.health', {})).status, 'ok');
    counts.health++;
  }
  async function observe(phase: string, activity: () => Promise<unknown>) {
    const pending = activity();
    // Keep a timed observation separate from the search latency samples.
    let done = false;
    void pending.then(() => { done = true; }, () => { done = true; });
    await sample(phase + '-early');
    if (!done) await sample(phase + '-active');
    await pending;
    await sample(phase + '-return');
  }
  async function quiet(phase: string) {
    for (const waitMs of [10000, 20000, 20000, 16000]) {
      await Bun.sleep(waitMs);
      await pageAndHealth();
      await sample(phase + '-' + waitMs + '-' + counts.pages);
    }
  }

  await pageAndHealth();
  await sample('ready');
  await search('first');
  await search('same-reader');
  await sample('semantic-warm');
  await quiet('quiet-before-busy');
  await search('after-idle');
  await search('warm-after-reopen');
  await observe('status-only', status);
  for (let i = 0; i < 8; i++) {
    await Bun.sleep(5500);
    await observe('mixed-' + i, () =>
      Promise.all([search('mixed-' + i), status(), pageAndHealth()]));
  }
  await quiet('quiet-after-busy');
  await search('after-busy-idle');
  await search('warm-after-busy');
  await pageAndHealth();
} finally {
  writeFileSync(join(run, 'evidence/search-reader-idle.json'), JSON.stringify({
    counts, timings, samples, fixture: { vectors: 20000, dimensions: 768, codexThreads: clients },
  }, null, 2));
  await socket.close();
  await app.cleanup();
}
