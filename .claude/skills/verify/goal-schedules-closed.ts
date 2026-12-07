import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { SessionGoalRepository } from '../../../packages/daemon/src/storage/repositories/session-goal-repository.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { SessionScheduler } from '../../../packages/daemon/src/lib/scheduler/session-schedules.ts';
import { JobQueueRepository } from '../../../packages/daemon/src/storage/repositories/job-queue-repository.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const dbPath = join(run, 'data/daemon.db');
assert(!existsSync(dbPath));
for (const name of ['data', 'bin', 'evidence']) mkdirSync(join(run, name), { recursive: true });
copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin/gh'));
process.env.PATH = `${join(run, 'bin')}:${process.env.PATH}`;
const evidence: Record<string, unknown> = {};
const until = async <T>(read: () => T | null | undefined | false, what: string): Promise<T> => {
  for (let i = 0; i < 150; i++) {
    const value = read();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
};

async function daemon<T>(work: (call: (name: string, input?: unknown) => Promise<any>, app: Awaited<ReturnType<typeof createDaemonApp>>) => Promise<T>): Promise<T> {
  const app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath, workspaceRoot: run }), disableWorktrees: true }, verbose: false });
  const hub = new MessageHub({ defaultSessionId: 'global' });
  const transport = new WebSocketClientTransport({ url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false, createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')) });
  try {
    assert.notEqual(app.server.port, 8399);
    hub.registerTransport(transport);
    await transport.initialize();
    return await work((name, input = {}) => hub.request<any>('operation.invoke', { name, input }), app);
  } finally {
    await transport.close();
    await app.cleanup();
  }
}

const rows = (db: { prepare: (sql: string) => { all: () => unknown[] } }) =>
  db.prepare('SELECT id, source_kind AS kind, source_id AS sourceId, status, pending_job_id AS pending FROM session_schedules ORDER BY source_kind').all() as { id: string; kind: string; sourceId: string; status: string; pending: string | null }[];

try {
  const seeded = await daemon(async (call, app) => {
    const root = (await call('neo.open')).sessionId;
    assert(root);
    const db = app.db.getDatabase();
    const goal = new SessionGoalRepository(db).create(root, { title: 'Old goal', doneTest: 'Done' }, Date.now());
    const scheduler = new SessionScheduler(db, new JobQueueRepository(db));
    const target = { adapter: 'hyperneo', id: root };
    const make = (sourceKind: string) => scheduler.create({ target, sourceKind, sourceId: goal.id, note: null, cadence: { kind: 'every', everyMs: 3_600_000 }, nudgeEvery: 4, createdBySession: root });
    const work = make('goal');
    const review = make('goal_review');
    const reminder = (await call('schedule.session.create', { target, cadence: { kind: 'every', everyMs: 3_600_000 }, note: 'Keep me' })).schedule;
    return { root, goalId: goal.id, jobs: [work.pendingJobId, review.pendingJobId], reminder: reminder.id };
  });
  const legacy = new Database(dbPath);
  try {
    legacy.exec("DELETE FROM migration_markers WHERE key = 'migration_551'");
    legacy.prepare(`UPDATE job_queue SET run_at = ? WHERE id IN (?, ?)`).run(Date.now() - 1000, ...seeded.jobs);
    legacy.prepare("UPDATE session_schedules SET next_run_at = ? WHERE source_kind IN ('goal', 'goal_review')").run(Date.now() - 1000);
    evidence.before = rows(legacy);
  } finally {
    legacy.close();
  }
  evidence.seeded = seeded;

  evidence.upgraded = await daemon(async (call, app) => {
    const db = app.db.getDatabase();
    assert(db.prepare("SELECT 1 FROM migration_markers WHERE key = 'migration_551'").get());
    const after = rows(db).filter((row) => row.sourceId === seeded.goalId || row.id === seeded.reminder);
    assert.equal(after.length, 3);
    for (const kind of ['goal', 'goal_review']) assert.deepEqual(after.find((row) => row.kind === kind)!.status, 'done');
    assert.equal(after.find((row) => row.kind === 'reminder')!.status, 'active');
    const jobs = await until(() => {
      const states = db.prepare('SELECT id, status, result, error FROM job_queue WHERE id IN (?, ?)').all(...seeded.jobs) as { status: string; result: string | null; error: string | null }[];
      return states.length === 2 && states.every((job) => job.status === 'completed') && states;
    }, 'the old goal wake jobs to finish');
    for (const job of jobs) assert(job.result?.includes('superseded'), JSON.stringify(job));
    const listed = await call('schedule.session.list', { target: { adapter: 'hyperneo', id: seeded.root } });
    assert(listed.ok, JSON.stringify(listed));
    const draft = { ownerSessionId: seeded.root, doneTest: 'Done', planner: { provider: 'anthropic', model: 'sonnet', effort: 'off' }, sink: { id: 'neo.todo', settings: {} } };
    const refused = await call('goal.session.create', { ...draft, title: 'Hourly', cadence: { kind: 'every', everyMs: 900000 } }).catch((error: Error) => ({ error: error.message }));
    assert(refused.error?.includes('cadence') && !refused.accepted, JSON.stringify(refused));
    const facts = await call('goal.facts', { ownerSessionId: seeded.root, goalId: seeded.goalId }).catch((error: Error) => ({ error: error.message }));
    assert(facts.error || !facts.accepted, JSON.stringify(facts));
    const metric = await call('goal.session.create', { ...draft, title: 'Ten adopters', metric: { name: 'adopters', target: 10, direction: 'increase', baseline: 2 } }).catch((error: Error) => ({ error: error.message }));
    assert(metric.error?.includes('metric') && !metric.accepted, JSON.stringify(metric));
    const point = await call('goal.journal.append', { ownerSessionId: seeded.root, goalId: seeded.goalId, done: 'Counted', effect: 'Three', worked: 'Guide' }).catch((error: Error) => ({ error: error.message }));
    assert(point.error || !point.accepted, JSON.stringify(point));
    return { after, jobs, listed: listed.schedules.map((row: { sourceKind: string; status: string; sourceLabel: string | null }) => ({ kind: row.sourceKind, status: row.status, label: row.sourceLabel })), refused, facts, metric, point };
  });
  console.log(`PASS the old goal and review schedules closed as done on upgrade with every row and job kept; their due wakes ended as superseded instead of failing; the reminder stayed active; goal.session.create refuses a cadence and a structured metric, and goal.journal.append and goal.facts are gone. ${run}/evidence/goal-schedules-closed.json`);
} finally {
  writeFileSync(join(run, 'evidence/goal-schedules-closed.json'), JSON.stringify(evidence, null, 2));
}
