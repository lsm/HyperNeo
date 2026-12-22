import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { GoalRoundRepository } from '../../../packages/daemon/src/storage/repositories/goal-round-repository.ts';
import { SessionGoalRepository } from '../../../packages/daemon/src/storage/repositories/session-goal-repository.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
for (const name of ['data', 'bin', 'evidence']) mkdirSync(join(run, name), { recursive: true });
copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin/gh'));
process.env.PATH = `${join(run, 'bin')}:${process.env.PATH}`;
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
const hub = new MessageHub({ defaultSessionId: 'global' });
let transport: WebSocketClientTransport | undefined;
const evidence: Record<string, unknown> = {};
const until = async <T>(read: () => T | null | undefined | false, what: string): Promise<T> => {
  for (let i = 0; i < 100; i++) { const value = read(); if (value) return value; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error(`timed out waiting for ${what}`);
};
try {
  app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }), disableGoalProcessing: true, disableWorktrees: true }, verbose: false });
  assert.notEqual(app.server.port, 8399);
  transport = new WebSocketClientTransport({ url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false, createSocket: url => createLocalSocket(url, join(run, 'data/local-rpc.credential')) });
  hub.registerTransport(transport); await transport.initialize();
  const call = (name: string, input: unknown = {}) => hub.request<any>('operation.invoke', { name, input });
  const ownerSessionId = (await call('neo.open')).sessionId; assert(ownerSessionId);
  const db = app.db.getDatabase();
  const rounds = (goalId: string) => db.prepare('SELECT id, number, session_id AS sessionId, event_cursor AS cursor, observed_revision AS revision, ended_at AS endedAt FROM goal_rounds WHERE goal_id = ? ORDER BY number').all(goalId) as Record<string, any>[];
  const starts = () => (db.prepare("SELECT payload, status FROM job_queue WHERE queue = 'goal.round.start' ORDER BY created_at").all() as { payload: string; status: string }[]).map((row) => ({ ...JSON.parse(row.payload), status: row.status }));
  const placeJobs = (goalId: string) => (db.prepare("SELECT status FROM job_queue WHERE queue = 'goal.place' AND json_extract(payload, '$.goalId') = ?").all(goalId) as { status: string }[]).map((row) => row.status);

  const planner = { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' };
  const sink = { id: 'neo.todo', settings: { target: { verb: 'start', adapter: 'hyperneo', provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' } } };
  const created = await call('goal.session.create', { ownerSessionId, title: 'Ten paying users', doneTest: 'Ten invoices paid', summary: 'Three users pay.', planner, sink });
  assert(created.accepted, JSON.stringify(created));
  assert.deepEqual({ planner: created.goal.planner, sink: created.goal.sink }, { planner, sink });
  const goalId = created.goal.id;
  const [first] = await until(() => rounds(goalId).length === 1 && rounds(goalId), 'the first round');
  assert.deepEqual({ number: first.number, cursor: first.cursor, revision: first.revision, endedAt: first.endedAt }, { number: 1, cursor: 1, revision: 1, endedAt: null });
  assert.deepEqual(starts().map(({ roundId }) => roundId), [first.id]);
  evidence.firstRound = first;

  const edited = await call('goal.session.update', { ownerSessionId, goalId, summary: 'Four users pay.' });
  assert(edited.accepted, JSON.stringify(edited));
  await until(() => placeJobs(goalId).every((status) => status === 'completed') && placeJobs(goalId).length === 2, 'the second place job');
  assert.equal(rounds(goalId).length, 1, 'a running round was started twice');
  evidence.placeJobs = placeJobs(goalId);

  const legacy = new SessionGoalRepository(db).create(ownerSessionId, { title: 'Old goal', doneTest: 'Done' }, Date.now());
  await until(() => placeJobs(legacy.id).every((status) => status === 'completed') && placeJobs(legacy.id).length === 1, 'the legacy place job');
  assert.deepEqual(rounds(legacy.id), [], 'a goal without a planner started a round');

  const roundSession = await app.sessionManager.createSession({ title: 'Goal round 1' });
  const stranger = await app.sessionManager.createSession({ title: 'Someone else' });
  await until(() => starts().find((start) => start.roundId === first.id && start.status === 'completed'), 'the round start job');
  db.prepare('UPDATE goal_rounds SET session_id = ? WHERE id = ?').run(roundSession, first.id);
  const scope = app.sessionManager.resolveCallerScope(roundSession);
  const strangerScope = app.sessionManager.resolveCallerScope(stranger);
  assert.equal(scope.role, 'goal_round');
  assert.equal(strangerScope.role, 'universal_read');
  const asRound = (sessionId: string, role: object, name: string, input: unknown) => invokeOperation(app!.sessionManager.getOperationRegistry(), name, input, { source: 'mcp', sessionId, ...role });
  const brief = await asRound(roundSession, scope, 'goal.round.brief', { roundId: first.id });
  assert.equal(brief.kind, 'completed', JSON.stringify(brief));
  const revision = (brief as { value: { revision: number } }).value.revision;
  const ask = { roundId: first.id, revision, note: 'Need a city.', summary: 'Four users pay.', question: 'Which city first?', measure: { observed: 'No current reading.', verdict: 'unknown', from: [] } };
  const denied = await asRound(stranger, strangerScope, 'goal.round.ask', ask);
  assert(denied.kind !== 'completed' || (denied as { value: { accepted: boolean; reason: string } }).value.reason.startsWith('not_round_session'), JSON.stringify(denied));
  const edit = await asRound(roundSession, scope, 'goal.session.update', { ownerSessionId, goalId, summary: 'x' });
  assert(edit.kind !== 'completed' || !(edit as { value: { accepted: boolean } }).value.accepted, `the round role changed the goal: ${JSON.stringify(edit)}`);
  const asked = await asRound(roundSession, scope, 'goal.round.ask', ask);
  assert.equal(asked.kind, 'completed', JSON.stringify(asked));
  assert.equal((asked as { value: { accepted: boolean } }).value.accepted, true, JSON.stringify(asked));
  db.prepare('UPDATE goal_rounds SET ended_at = ? WHERE id = ?').run(Date.now(), first.id);
  assert.equal(app.sessionManager.resolveCallerScope(roundSession).role, 'universal_read', 'a closed round kept its role');
  evidence.roles = { scope, strangerScope, denied, edit, asked };
  evidence.rounds = rounds(goalId);
  evidence.starts = starts();
  await app.jobProcessor.stop();
  const queue = new GoalRoundRepository(db);
  const queued = await call('goal.session.create', { ownerSessionId, title: 'Pause before dispatch', doneTest: 'One invoice paid', summary: 'None paid.', planner, sink });
  assert(queued.accepted, JSON.stringify(queued));
  const target = { ownerSessionId, goalId: queued.goal.id };
  const pending = crypto.randomUUID();
  assert.equal((await queue.place(target.goalId, pending, Date.now())).roundId, pending);
  assert(await queue.startFacts(pending));
  assert((await call('goal.session.update', { ...target, status: 'paused' })).accepted);
  evidence.paused = rounds(target.goalId);
  assert.equal(await queue.startFacts(pending), null, 'paused goal still admits queued start');
  assert((await call('goal.session.update', { ...target, status: 'active' })).accepted);
  const fresh = crypto.randomUUID();
  assert.equal((await queue.place(target.goalId, fresh, Date.now())).roundId, fresh);
  assert.equal(await queue.startFacts(pending), null);
  assert(await queue.startFacts(fresh));
  evidence.resumed = rounds(target.goalId);
  console.log('PASS pause withdrew the queued start and resume admitted only a fresh round');
  console.log(`PASS a goal created with a planner and sink kept both and opened round 1 at its last event with a goal.round.start job; an edit while it ran opened no second round; a goal without a planner opened none; only the open round's session resolved to goal_round and could act on it. ${run}/evidence/goal-place.json`);
} finally {
  writeFileSync(join(run, 'evidence/goal-place.json'), JSON.stringify(evidence, null, 2));
  await transport?.close(); await app?.cleanup();
}
