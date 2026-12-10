import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { SessionGoalRepository } from '../../../packages/daemon/src/storage/repositories/session-goal-repository.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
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

try {
  const seeded = await daemon(async (call, app) => {
    const ownerSessionId = (await call('neo.open')).sessionId;
    assert(ownerSessionId);
    const goals = new SessionGoalRepository(app.db.getDatabase());
    const make = (title: string) =>
      goals.create(ownerSessionId, { title, doneTest: 'Ten invoices paid', summary: `${title}: three pay.` }, Date.now()).id;
    const withAsk = make('Ten paying users');
    const noAsk = make('Plan the trip');
    const asks = new NeoAskTodoRepository(app.db.getDatabase());
    asks.openMatter({ id: crypto.randomUUID(), goalId: withAsk, sessionId: ownerSessionId, projectId: null, originMessageId: null, title: 'Ten paying users', request: 'Reach ten paying users', createdAt: Date.now() });
    const db = app.db.getDatabase();
    db.prepare('UPDATE neo_goals SET works_note = ? WHERE id = ?').run('Demos convert; cold mail does not.', withAsk);
    db.prepare('INSERT INTO goal_journal (id, goal_id, session_id, done, effect, evidence, worked, failed, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(crypto.randomUUID(), withAsk, ownerSessionId, 'Sent five demos', 'Two signed', JSON.stringify([{ kind: 'url', ref: 'https://example.test/crm' }]), 'Demos', 'Cold mail', Date.now());
    const config = JSON.parse((app.db.getDatabase().prepare('SELECT config FROM sessions WHERE id = ?').get(ownerSessionId) as { config: string }).config);
    return { ownerSessionId, withAsk, noAsk, model: config.model as string };
  });
  const legacy = new Database(dbPath);
  try {
    legacy.exec("CREATE VIEW neo_asks AS SELECT * FROM neo_matters; DELETE FROM migration_markers WHERE key = 'migration_550'");
    evidence.beforeUpgrade = legacy.prepare('SELECT id, planner, sink, summary FROM neo_goals ORDER BY title').all();
  } finally {
    legacy.close();
  }
  evidence.seeded = seeded;

  const upgraded = await daemon(async (call, app) => {
    const db = app.db.getDatabase();
    db.exec('DROP VIEW neo_asks');
    assert(db.prepare("SELECT 1 FROM migration_markers WHERE key = 'migration_550'").get());
    const get = async (goalId: string) => (await call('goal.session.get', { ownerSessionId: seeded.ownerSessionId, goalId })).goal;
    const a = await get(seeded.withAsk);
    const b = await get(seeded.noAsk);
    for (const goal of [a, b]) {
      assert.equal(goal.planner.model, seeded.model);
      assert.deepEqual({ id: goal.sink.id, verb: goal.sink.settings.target.verb, adapter: goal.sink.settings.target.adapter, model: goal.sink.settings.target.model }, { id: 'neo.todo', verb: 'start', adapter: 'hyperneo', model: seeded.model });
    }
    for (const text of ['Ten paying users: three pay.', 'Demos convert; cold mail does not.', 'Sent five demos', 'Two signed', 'Cold mail', 'https://example.test/crm']) assert(a.summary.includes(text), `summary lacks ${text}`);
    assert.equal(a.worksNote, 'Demos convert; cold mail does not.');
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM goal_journal WHERE goal_id = ?').get(seeded.withAsk) as { n: number }).n, 1);
    const state = async (goalId: string) => (await call('goal.state.get', { goalId })).place;
    const rounds = (goalId: string) => db.prepare('SELECT number FROM goal_rounds WHERE goal_id = ?').all(goalId);
    await until(() => rounds(seeded.withAsk).length === 1, 'the migrated goal with an open ask to open round 1');
    const questions = db.prepare('SELECT text, answered_at AS answeredAt FROM goal_questions WHERE goal_id = ?').all(seeded.noAsk);
    assert.deepEqual(questions, [{ text: 'This goal has no open ask for its steps: approve a new one or stop the goal.', answeredAt: null }]);
    assert.equal(await state(seeded.noAsk), 'human');
    assert.deepEqual(rounds(seeded.noAsk), []);
    return { withAsk: { planner: a.planner, sink: a.sink, summary: a.summary, place: await state(seeded.withAsk), rounds: rounds(seeded.withAsk) }, noAsk: { planner: b.planner, place: 'human', questions } };
  });
  evidence.upgraded = upgraded;

  const restarted = await daemon(async (call, app) => {
    const db = app.db.getDatabase();
    const goals = db.prepare('SELECT id, planner, sink, summary, revision FROM neo_goals ORDER BY title').all();
    const questions = (db.prepare('SELECT COUNT(*) AS n FROM goal_questions').get() as { n: number }).n;
    assert.equal(questions, 1);
    assert.equal((await call('goal.session.get', { ownerSessionId: seeded.ownerSessionId, goalId: seeded.withAsk })).goal.summary, upgraded.withAsk.summary);
    return { goals, questions };
  });
  evidence.restarted = restarted;
  console.log(`PASS legacy goals upgraded on a real daemon start: both took the owner's model as planner and Neo's todo sink, the journal and works note folded into the summary with the journal row kept, the goal with an open ask opened round 1, the goal without one waits in human with its question, and a restart changed nothing. ${run}/evidence/goal-legacy-migration.json`);
} finally {
  writeFileSync(join(run, 'evidence/goal-legacy-migration.json'), JSON.stringify(evidence, null, 2));
}
