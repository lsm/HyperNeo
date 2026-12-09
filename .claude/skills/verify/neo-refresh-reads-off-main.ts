import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { neoFolder } from '../../../packages/daemon/src/lib/neo/folder.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
mkdirSync(join(run, 'evidence'), { recursive: true });

const root = 'neo:10000000-0000-4000-8000-000000012951';
const at = new Date(Date.now() - 60_000).toISOString();
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const evidence: Record<string, unknown> = {};
const shapes = {
  answers: 'worker_answers_json IS NOT NULL',
  cards: "archive_json IS NOT NULL AND state = 'answered'",
  aliases: 'FROM neo_project_workspaces WHERE project_id = ?',
  wakes: 'FROM session_schedule_wakes',
} as const;
const mainReads = { answers: 0, cards: 0, aliases: 0, wakes: 0 };
let ws: WebSocket | undefined;
const lag = () => {
  let max = 0;
  let tick = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    max = Math.max(max, now - tick - 10);
    tick = now;
  }, 10);
  return () => (clearInterval(timer), Math.round(max));
};
try {
  const db = app.db.getDatabase();
  await app.db.createSession({
    id: root,
    title: 'Synthetic Neo',
    workspacePath: neoFolder(),
    createdAt: at,
    lastActiveAt: at,
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  const repo = new NeoRepository(db);
  repo.reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  repo.saveProject({ id: 'proof-project', title: 'Proof', summary: 'Proof', context: '' }, 0);
  db.prepare('INSERT INTO neo_project_workspaces (project_id, alias) VALUES (?, ?)').run(
    'proof-project',
    'repo:synthetic/proof'
  );
  repo.saveProject({ id: 'proof-child', title: 'Child', summary: 'Child', context: '' }, 0);
  assert.deepEqual(repo.moveProject('proof-child', 'proof-project', 1), { ok: true });
  db.exec("UPDATE neo_concerns SET epic_url = 'https://github.com/synthetic/proof/issues/' || rowid");

  const waitCell = new Int32Array(new SharedArrayBuffer(4));
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    for (const [kind, shape] of Object.entries(shapes) as [keyof typeof shapes, string][])
      if (sql.includes(shape)) {
        mainReads[kind]++;
        if (mainReads[kind] === 1) Atomics.wait(waitCell, 0, 0, 1200);
      }
    return prepare(sql);
  }) as typeof db.prepare;
  try {
    let stop = lag();
    const job = app.jobQueue.enqueue({ queue: 'neo.work.driver.refresh', payload: { scope: 'proof' }, runAt: Date.now() });
    const deadline = performance.now() + 30000;
    for (;;) {
      const current = app.jobQueue.getJob(job.id)!;
      if (current.status === 'completed') break;
      assert(!['dead', 'failed'].includes(current.status), JSON.stringify(current));
      assert(performance.now() < deadline, 'the driver refresh did not complete');
      await new Promise((done) => setTimeout(done, 20));
    }
    evidence.refreshLagMs = stop();

    ws = new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`, {
      headers: { authorization: `Bearer ${await readLocalCredential()}` },
    } as never);
    await new Promise<void>((done, fail) => {
      ws!.onopen = () => done();
      ws!.onerror = () => fail(new Error('RPC unavailable'));
    });
    stop = lag();
    const snapshot = await new Promise<any>((done, fail) => {
      const id = crypto.randomUUID();
      ws!.onmessage = (event) => {
        const reply = JSON.parse(String(event.data));
        if (reply.id !== id && reply.requestId !== id) return;
        reply.error ? fail(new Error(JSON.stringify(reply.error))) : done(reply.data);
      };
      ws!.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method: 'operation.invoke',
        data: { name: 'neo.snapshot', input: {} }, timestamp: new Date().toISOString(), version: '1.0.0' }));
    });
    evidence.snapshotLagMs = stop();
    const value = snapshot.value ?? snapshot;
    evidence.snapshotAliases = Object.fromEntries(
      value.projects.map((item: { id: string; workspaceAliases?: string[] }) => [item.id, item.workspaceAliases])
    );
    evidence.snapshotWakes = value.wakes;
  } finally {
    db.prepare = prepare;
  }
  evidence.mainReads = mainReads;
  assert.deepEqual(evidence.snapshotWakes, [], 'the snapshot still lists wake history');
  const aliases = evidence.snapshotAliases as Record<string, string[]>;
  assert(aliases['proof-project']?.includes('repo:synthetic/proof'), 'the snapshot lists the project aliases');
  assert.deepEqual(aliases['proof-child'], aliases['proof-project'], 'a child project inherits its parent aliases');
  assert.deepEqual(mainReads, { answers: 0, cards: 0, aliases: 0, wakes: 0 }, 'refresh and snapshot reads must stay off the event loop');
  assert((evidence.refreshLagMs as number) < 1000, 'driver refresh must keep the event loop responsive');
  assert((evidence.snapshotLagMs as number) < 1000, 'neo.snapshot must keep the event loop responsive');
  console.log('neo refresh reads off main: PASS');
} finally {
  ws?.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/neo-refresh-reads.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
}
