import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { heapStats } from 'bun:jsc';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
const run = process.argv[2]!;
const rounds = 24;
assert.equal(process.platform, 'darwin');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
mkdirSync(join(run, 'evidence'), { recursive: true });
const home = join(run, 'home'),
  repo = join(run, 'workspace'),
  worktreesDir = join(home, '.codex', 'worktrees');
const live = join(repo, 'live');
for (const dir of [worktreesDir, live]) mkdirSync(dir, { recursive: true });
const statePath = join(home, '.codex', 'state_5.sqlite');
const state = new Database(statePath);
state.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY,name TEXT,title TEXT,first_user_message TEXT,cwd TEXT,source TEXT,archived INTEGER,updated_at_ms INTEGER,rollout_path TEXT);
CREATE TABLE projects (id TEXT PRIMARY KEY,name TEXT,updated_at_ms INTEGER);
CREATE TABLE project_roots (project_id TEXT,position INTEGER,path TEXT);`);
const row = state.prepare("INSERT INTO threads VALUES (?,?,'','',?,'desktop',?,1000,?)");
const rollout = (id: number) => join(run, 'rollout-' + id + '.jsonl');
const payload =
  JSON.stringify({
    type: 'response_item',
    payload: { type: 'function_call_output', output: 'artifact line '.repeat(150) },
  }) + '\n';
state.transaction(() => {
  for (let i = 0; i < 3026; i++)
    row.run(
      'thread-' + i,
      'Synthetic ' + i,
      i < 71 ? live : join(worktreesDir, 'archived-' + (i % 2311)),
      i < 71 ? 0 : 1,
      i < rounds ? rollout(i) : ''
    );
  for (let i = 0; i < 23; i++) {
    state.prepare('INSERT INTO projects VALUES (?,?,1000)').run('p' + i, 'Synthetic Project ' + i);
    state.prepare('INSERT INTO project_roots VALUES (?,0,?)').run('p' + i, join(repo, 'p' + i));
  }
})();
state.close();
for (let i = 0; i < rounds; i++) {
  const timestamp = new Date().toISOString();
  const input =
    JSON.stringify({
      type: 'response_item',
      timestamp,
      payload: {
        id: 'input-' + i,
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Synthetic input ' + i }],
      },
    }) + '\n';
  const header =
    JSON.stringify({
      type: 'event_msg',
      timestamp,
      payload: { type: 'task_started', turn_id: 'turn-' + i },
    }) + '\n';
  const end =
    JSON.stringify({
      type: 'event_msg',
      timestamp,
      payload: {
        type: 'task_complete',
        turn_id: 'turn-' + i,
        last_agent_message: 'Completed synthetic ' + i,
      },
    }) + '\n';
  writeFileSync(
    rollout(i),
    payload.repeat(Math.ceil((4 * 1024 * 1024) / payload.length)) + input + header + end
  );
}
const app = await createDaemonApp({
  config: {
    ...getConfig({
      host: '127.0.0.1',
      port: 0,
      dbPath: join(run, 'data/daemon.db'),
      workspaceRoot: repo,
    }),
    disableGoalProcessing: true,
  },
  verbose: false,
});
const results: {
  phase: string;
  footprint: number;
  heapMiB: number;
  externalMiB: number;
  committedMiB: number;
}[] = [];
const sample = (phase: string) => {
  const m = process.memoryUsage(),
    h = heapStats();
  const footprint = Number(
    execFileSync('/usr/bin/footprint', ['-p', String(process.pid), '--noCategories'], {
      encoding: 'utf8',
    }).match(/Footprint: (\d+) MB/)?.[1]
  );
  assert(Number.isFinite(footprint));
  const result = {
    phase,
    footprint,
    heapMiB: Math.round(m.heapUsed / 1048576),
    externalMiB: Math.round(m.external / 1048576),
    committedMiB: Math.round(h.mimalloc.committed.current / 1048576),
  };
  results.push(result);
  console.log(JSON.stringify(result));
};
try {
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  sample('cold');
  const hub = new MessageHub({ defaultSessionId: 'global', timeout: 12000 });
  const socket = new WebSocketClientTransport({
    url: 'ws://127.0.0.1:' + app.server.port + '/ws',
    autoReconnect: false,
    createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
  });
  hub.registerTransport(socket);
  await socket.initialize();
  try {
    assert.equal((await hub.request<{ status: string }>('system.health', {})).status, 'ok');
    const read = async (i: number) => {
      const reply = await hub.request<{
        ok: boolean;
        value?: {
          turnEnds?: Array<{ message: string }>;
          inputEvidence?: { state: string; exchange?: { text: string }[] };
        };
      }>('operation.invoke', {
        name: 'work.status',
        input: {
          ref: { adapter: 'codex-desktop', id: 'thread-' + i },
          receipt: { executionId: 'thread-' + i, inputId: 'input-' + i },
        },
      });
      assert.equal(reply.ok, true, JSON.stringify(reply));
      assert.equal(reply.value?.turnEnds?.at(-1)?.message, 'Completed synthetic ' + i);
      assert.equal(reply.value?.inputEvidence?.state, 'observed');
      assert.equal(reply.value?.inputEvidence?.exchange?.[0]?.text, 'Synthetic input ' + i);
      assert.equal(reply.value?.inputEvidence?.exchange?.at(-1)?.text, 'Completed synthetic ' + i);
    };
    await read(0);
    sample('first-status');
    await Bun.sleep(2500);
    sample('before-batch');
    const start = performance.now();
    const batch = Promise.all(Array.from({ length: rounds }, (_, i) => read(i)));
    let done = false;
    batch.then(
      () => {
        done = true;
      },
      () => {
        done = true;
      }
    );
    for (let sampleCount = 0; !done && sampleCount < 12; sampleCount++) {
      await Bun.sleep(65);
      sample('batch-' + sampleCount);
    }
    await batch;
    sample('status-returned');
    const elapsedMs = Math.round(performance.now() - start);
    await Bun.sleep(10000);
    sample('settled');
    const before = results.find((row) => row.phase === 'before-batch')!.footprint;
    const peak = Math.max(
      ...results
        .filter((row) => row.phase.startsWith('batch-') || row.phase === 'status-returned')
        .map((row) => row.footprint)
    );
    const burstGrowthMiB = peak - before;
    console.log(JSON.stringify({ rounds, elapsedMs, burstGrowthMiB }));
    await writeFile(
      join(run, 'evidence/codex-status-memory.json'),
      JSON.stringify({ rounds, elapsedMs, burstGrowthMiB, results }, null, 2)
    );
    assert(burstGrowthMiB <= 240, `Status burst grew daemon footprint by ${burstGrowthMiB} MiB`);
  } finally {
    await socket.close();
  }
} finally {
  await app.cleanup();
}
