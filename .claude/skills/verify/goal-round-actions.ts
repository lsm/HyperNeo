import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { proposalQuestionId } from '../../../packages/daemon/src/lib/neo/proposal.ts';
import { GoalStepRepository } from '../../../packages/daemon/src/storage/repositories/goal-step-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { SessionGoalRepository } from '../../../packages/daemon/src/storage/repositories/session-goal-repository.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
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
const network = globalThis.fetch;
globalThis.fetch = (() => { throw new Error('External HTTP disabled'); }) as typeof fetch;
try {
  app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }), disableGoalProcessing: true, disableWorktrees: true }, verbose: false });
  assert.notEqual(app.server.port, 8399);
  transport = new WebSocketClientTransport({ url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false, createSocket: url => createLocalSocket(url, join(run, 'data/local-rpc.credential')) });
  hub.registerTransport(transport); await transport.initialize();
  const call = (name: string, input: unknown = {}) => hub.request<any>('operation.invoke', { name, input });
  for (const name of ['goal.round.step', 'goal.round.ask', 'goal.round.wait', 'goal.round.complete']) assert((await call('operations.describe', { name })).found, `${name} is not registered`);
  const sessionId = (await call('neo.open')).sessionId; assert(sessionId);
  const db = app.db.getDatabase();
  const { id: goalId } = new SessionGoalRepository(db).create(sessionId, { title: 'Ten paying users', doneTest: 'Ten invoices paid', summary: 'Three users pay.' }, Date.now());
  db.prepare("UPDATE goal_events SET detail = ? WHERE goal_id = ? AND kind = 'create'").run(JSON.stringify({stepLimit:1}), goalId);
  const schedules = () => db.prepare('SELECT source_kind AS kind, status FROM session_schedules WHERE source_id = ?').all(goalId);
  const schedulesAtStart = schedules();
  const asks = new NeoAskTodoRepository(db);
  asks.openMatter({ id: 'goal-ask', projectId: null, sessionId, originMessageId: 'm-goal', title: 'Ten paying users', request: 'Ten paying users', createdAt: Date.now() });
  asks.askQuestion(proposalQuestionId('goal-ask'), 'goal-ask', { text: 'Start it?', kind: 'yesno', options: null, multiple: false, noLabel: null, yesLabel: null }, Date.now());
  assert(asks.linkMatterGoal('goal-ask', goalId, Date.now()));
  const target = { verb: 'start', adapter: 'hyperneo', provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' };
  db.prepare('UPDATE neo_goals SET sink = ? WHERE id = ?').run(JSON.stringify({ id: 'neo.todo', settings: { target } }), goalId);
  let number = 0;
  const roundSession = await app.sessionManager.createSession({ title: 'Goal round' });
  const round = () => { number += 1; db.prepare('INSERT INTO goal_rounds (id, goal_id, number, session_id, started_at, observed_revision, event_cursor) VALUES (?, ?, ?, ?, ?, 1, 0)').run(`r${number}`, goalId, number, roundSession, Date.now()); return `r${number}`; };
  const roundCall = async (name: string, input: unknown) => {
    const outcome = await invokeOperation(app!.sessionManager.getOperationRegistry(), name, input, { source: 'mcp', sessionId: roundSession, ...app!.sessionManager.resolveCallerScope(roundSession) });
    assert.equal(outcome.kind, 'completed', JSON.stringify(outcome));
    return (outcome as { value: any }).value;
  };
  const brief = async (roundId: string) => { const read = await roundCall('goal.round.brief', { roundId }); assert(read.accepted, JSON.stringify(read)); return read; };
  const steps = () => db.prepare('SELECT id, title, status, sink_ref AS sinkRef, note, outcome FROM goal_steps WHERE goal_id = ? ORDER BY created_at, id').all(goalId) as Record<string, any>[];
  const draft = (title: string) => ({ title, doneWhen: `${title} is done`, instruction: `Do ${title}.`, plan: false });

  const unknown = { observed: 'No current reading.', verdict: 'unknown', from: [] };
  const r1 = round();
  const { revision } = await brief(r1);
  const idle = await roundCall('goal.round.wait', { roundId: r1, revision, note: 'Nothing to wait on.', summary: 'Three users pay.', reason: 'none', measure: unknown });
  assert(!idle.accepted && idle.reason.startsWith('nothing_open'), JSON.stringify(idle));
  const unconfirmed = await roundCall('goal.round.complete', {
    roundId: r1, revision, note: 'Ten invoices paid.', summary: 'Ten invoices paid.',
    measure: { observed: 'Ten invoices paid.', verdict: 'met', from: [1] },
  });
  evidence.unconfirmed = unconfirmed;
  assert(!unconfirmed.accepted && unconfirmed.reason.startsWith('met_needs_confirm:'), JSON.stringify(unconfirmed));
  const submit = () => roundCall('goal.round.step', { roundId: r1, revision, note: 'Price the plan first.', summary: 'Three users pay; pricing next.', measure: unknown, steps: [draft('Price the paid plan')] });
  const attempts = await Promise.all([submit(), submit(), submit()]);
  evidence.attempts = attempts;
  assert.equal(attempts.filter(reply => reply.accepted).length, 1, JSON.stringify(attempts));
  assert.equal(attempts.filter(reply => !reply.accepted && reply.reason.startsWith('round_closed:')).length, 2);
  assert.equal(steps().length, 1);
  const handed = attempts.find(reply => reply.accepted);
  const again = await roundCall('goal.round.ask', { roundId: r1, revision, note: 'x', summary: 'x', question: 'x', measure: unknown });
  assert(!again.accepted && again.reason.startsWith('round_closed'), JSON.stringify(again));
  const held = await until(() => steps()[0]?.note.startsWith('ask_not_accepted') && steps()[0], 'the held submit');
  assert.equal(held.sinkRef, null);
  evidence.held = held;

  const r2 = round();
  const read2 = await brief(r2);
  const stale = await roundCall('goal.round.step', { roundId: r2, revision: read2.revision - 1, note: 'x', summary: 'x', measure: unknown, steps: [draft('Stale')] });
  assert(!stale.accepted && stale.reason.startsWith('goal_changed'), JSON.stringify(stale));
  const cap = await roundCall('goal.round.step', { roundId: r2, revision: read2.revision, note: 'x', summary: 'x', measure: unknown, steps: [draft('A'), draft('B'), draft('C')] });
  assert(!cap.accepted && cap.reason.startsWith('too_many_open_steps'), JSON.stringify(cap));
  const extra = await roundCall('goal.round.step', { roundId: r2, revision: read2.revision, note: 'Try another step.', summary: 'Two steps.', measure: unknown, steps: [draft('Extra')] });
  evidence.extra = extra;
  assert(!extra.accepted && extra.reason.startsWith('step_limit:'), JSON.stringify(extra));
  assert.equal(steps().length, 1);
  assert.match(read2.brief, /Steps remaining: 0 of 1/);
  console.log('PASS: a held step reserved the only slot; a second round could not add another');
  const answered = await call('neo.question.answer', { questionId: proposalQuestionId('goal-ask'), answer: 'yes' });
  evidence.answered = answered;
  const taken = await until(() => steps()[0]?.sinkRef && steps()[0], 'the re-run submit after yes');
  const todo = asks.getTodo(taken.sinkRef);
  assert.equal(todo?.check?.params.stepId, taken.id);
  assert.equal(asks.listTodos('goal-ask').length, 1);
  console.log('PASS: three concurrent calls produced one step and one todo');
  evidence.taken = { step: taken, todo: { id: todo?.id, title: todo?.title, check: todo?.check } };

  const asked = await roundCall('goal.round.ask', { roundId: r2, revision: read2.revision, note: 'Which city?', summary: 'Three users pay; pricing is out.', question: 'Which city do we sell in first?', measure: unknown });
  assert(asked.accepted, JSON.stringify(asked));
  evidence.questions = db.prepare('SELECT text, answered_at AS answeredAt FROM goal_questions WHERE goal_id = ?').all(goalId);
  assert.deepEqual(evidence.questions, [{ text: 'Which city do we sell in first?', answeredAt: null }]);

  const r3 = round();
  const read3 = await brief(r3);
  assert(read3.brief.includes('Summary: Three users pay; pricing is out.') && read3.brief.includes('Round 2 (ask): Which city?'), read3.brief);
  const done = await roundCall('goal.round.complete', { roundId: r3, revision: read3.revision, note: 'Ten invoices paid.', summary: 'Done.', measure: { observed: 'Nine invoices paid.', verdict: 'near', from: [1] } });
  assert(!done.accepted && done.reason.startsWith('not_met:'), JSON.stringify(done));
  const goal = await call('goal.session.get', { ownerSessionId: sessionId, goalId });
  assert.equal(goal.goal.status, 'active');
  evidence.schedulesBefore = schedulesAtStart;
  evidence.schedulesAfter = schedules();
  assert.deepEqual(schedulesAtStart, [], 'the goal started with schedules');
  assert.deepEqual(evidence.schedulesAfter, [], 'an action created a schedule');
  evidence.replies = { idle, handed, again, stale, cap, asked, done, brief: read3.brief };
  evidence.rounds = db.prepare('SELECT number, outcome, note FROM goal_rounds WHERE goal_id = ? ORDER BY number').all(goalId);
  await app.jobProcessor.stop();
  assert(todo);
  const stepRows = new GoalStepRepository(db);
  const actor = new NeoTodoSessionRepository(db);
  actor.bind(todo.id, { adapter: 'space', id: 'closed-worker' }, Date.now());
  asks.updateTodo(asks.getTodo(todo.id)!, { state: 'done' }, Date.now());
  const { revision: todoRevision } = db.prepare('SELECT revision FROM neo_todos WHERE id = ?').get(todo.id) as { revision: number };
  const settled = await stepRows.saveStatus(taken.id, {
    status: 'settled', working: false, note: '', handoff: 'Receipt checked.', outcome: 'done',
    reportRevision: todoRevision, settledAt: Date.now(),
  }, 'fixture');
  assert(settled);
  const settleCount = () => (db.prepare("SELECT COUNT(*) AS count FROM goal_events WHERE kind = 'settle' AND goal_id = ?")
    .get(goalId) as { count: number }).count;
  const settlesBefore = settleCount();
  let sends = 0;
  let reportDuringSend = async () => {};
  const original = app.sessionManager.getOperationRegistry();
  const scripted = createOperationRegistry(original.entries.map(entry => {
    if (entry.name === 'work.status') return {
      ...entry, execute: async () => ({ ok: true, value: { status: 'done', lastActivityAt: 1 } }),
    };
    if (entry.name === 'work.send') return {
      ...entry, execute: async () => {
        sends += 1;
        assert.equal((await stepRows.get(taken.id))?.status, 'open');
        await reportDuringSend();
        return { ok: false, reason: 'not_open', detail: 'The saved worker closed.' };
      },
    };
    return entry;
  }));
  app.sessionManager.setOperationRegistryProvider(() => scripted);
  const changeStatus = (status: string) => call('goal.session.update', { ownerSessionId: sessionId, goalId, status });
  assert((await changeStatus('paused')).accepted);
  const pausedFollowUp = await call('neo.todo.continue', { todoId: todo.id, message: 'Check another receipt.' });
  console.log('Follow-up sends while paused:', sends, JSON.stringify(pausedFollowUp));
  assert.equal(sends, 0);
  assert.match(pausedFollowUp.reason, /^goal_inactive:/);
  assert.deepEqual(await stepRows.get(taken.id), settled);
  evidence.pausedFollowUp = { sends, pausedFollowUp };
  assert((await changeStatus('active')).accepted);
  const resumed = await brief(r3);
  assert.match(resumed.brief, /Steps remaining: 0 of 1/);
  const another = await roundCall('goal.round.step', { roundId: r3, revision: resumed.revision, note: 'Resume after settlement.', summary: 'Check budget.', measure: unknown, steps: [draft('Extra after resume')] });
  assert(!another.accepted && another.reason.startsWith('step_limit:'), JSON.stringify(another));
  assert.equal(steps().length, 1);
  assert.equal(asks.listTodos('goal-ask').length, 1);
  evidence.afterResume = another;
  console.log('PASS: settling, pausing and resuming did not replenish the allowance');
  const continued = await call('neo.todo.continue', { todoId: todo.id, message: 'Check another receipt.' });
  const restored = await stepRows.get(taken.id);
  evidence.refusedFollowUp = { sends, continued, restored, settlesBefore, settlesAfter: settleCount() };
  assert.equal(sends, 1);
  assert.equal(continued.ok, false);
  assert.match(continued.reason, /saved worker closed/);
  assert.equal(asks.getTodo(todo.id)?.state, 'done');
  assert.deepEqual(restored, { ...settled, reportRevision: todoRevision + 1 });
  assert.equal(settleCount(), settlesBefore);

  const currentTodoRevision = () => (db.prepare('SELECT revision FROM neo_todos WHERE id = ?')
    .get(todo.id) as { revision: number }).revision;
  asks.updateTodo(asks.getTodo(todo.id)!, { state: 'doing' }, Date.now());
  assert(await stepRows.saveStatus(taken.id, {
    status: 'open', working: true, note: 'Running', handoff: null, outcome: null,
    reportRevision: currentTodoRevision(), settledAt: null,
  }, 'fixture'));
  asks.updateTodo(asks.getTodo(todo.id)!, { state: 'done', evidence: 'Another receipt checked.' }, Date.now());
  const queuedRevision = currentTodoRevision();
  const pending = db.prepare(`SELECT payload FROM job_queue WHERE queue = 'neo.goal.step.report'
    AND json_extract(payload, '$.stepId') = ? AND json_extract(payload, '$.revision') = ?`)
    .get(taken.id, queuedRevision) as { payload: string };
  const pendingReport = JSON.parse(pending.payload);
  assert.equal(pendingReport.outcome, 'done');
  reportDuringSend = async () => {
    const old = await call('goal.step.report', pendingReport);
    evidence.fencedSettle = old;
    assert.equal(old.accepted, true);
    assert.equal(old.applied, false);
  };
  const refusedPending = await call('neo.todo.continue', { todoId: todo.id, message: 'Review a third receipt.' });
  const afterPending = await stepRows.get(taken.id);
  evidence.pendingSettle = { refusedPending, afterPending, settlesAfter: settleCount() };
  assert.equal(sends, 2);
  assert.equal(refusedPending.ok, false);
  assert.equal(afterPending?.status, 'settled');
  assert.equal(afterPending?.handoff, pendingReport.handoff);
  assert.equal(settleCount(), settlesBefore + 1);

  const edited = await call('goal.session.update', { ownerSessionId: sessionId, goalId, doneTest: 'Twelve invoices paid' });
  assert(edited.accepted, JSON.stringify(edited));
  const staleFollowUp = await call('neo.todo.continue', { todoId: todo.id, message: 'Use the old standard.' });
  console.log('Follow-up sends after a standard change:', sends - 2, JSON.stringify(staleFollowUp));
  assert.equal(sends, 2);
  assert.match(staleFollowUp.reason, /^goal_preview_changed/);
  assert.deepEqual(await stepRows.get(taken.id), afterPending);
  evidence.staleFollowUp = staleFollowUp;

  db.prepare('DELETE FROM goal_steps WHERE id = ?').run(taken.id);
  const missing = await call('neo.todo.continue', { todoId: todo.id, message: 'Check another receipt.' });
  evidence.missingStep = { reply: missing, sendsAfterDeletion: sends - 2 };
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /^not_found:/);
  assert.equal(sends, 2);
  console.log('PASS refused sends=2; restored settlements=1; fenced settlements recovered=1; missing steps refused=1; sends after deletion=0');
  console.log(`PASS goal.round.* acted once per round and refused stale, over-cap and idle actions; the daemon's submit job held the step on the unanswered card and handed it to a todo after the human said yes; ask wrote a question and a near reading could not complete the goal. ${run}/evidence/goal-round-actions.json`);
} finally {
  writeFileSync(join(run, 'evidence/goal-round-actions.json'), JSON.stringify(evidence, null, 2));
  await transport?.close(); await app?.cleanup();
  globalThis.fetch = network;
}
