import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { createNeoTodoSink, neoAskStartPlace } from '../../../packages/daemon/src/lib/neo/goal-sink.ts';
import { proposalQuestionId } from '../../../packages/daemon/src/lib/neo/proposal.ts';
import { neoTodoPolicies } from '../../../packages/daemon/src/lib/neo/packs/todo-policies.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { SessionGoalRepository } from '../../../packages/daemon/src/storage/repositories/session-goal-repository.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { neoTodoRunnerWrites } from '../../../packages/daemon/src/storage/repositories/neo-todo-runner-state.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const seedRun = process.argv[3] === '--seed';
const receipt = join(run, 'evidence/goal-sink.json');
assert(!existsSync(join(run, 'data/daemon.db')));
if (!seedRun) {
  const child = spawnSync(process.execPath, [...process.execArgv, process.argv[1], run, '--seed'], { stdio: 'inherit' });
  assert.equal(child.status, 0, child.error?.message ?? child.signal ?? 'seed daemon failed');
  assert(existsSync(receipt));
}
for (const name of ['data', 'bin', 'evidence']) mkdirSync(join(run, name), { recursive: true });
copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin/gh'));
process.env.PATH = `${join(run, 'bin')}:${process.env.PATH}`;
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let transport: WebSocketClientTransport | undefined;
const evidence: Record<string, unknown> = seedRun ? {} : JSON.parse(readFileSync(receipt, 'utf8'));
const until = async <T>(read: () => T | null | undefined, what: string): Promise<T> => {
  for (let i = 0; i < 100; i++) { const value = read(); if (value) return value; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error(`timed out waiting for ${what}`);
};
async function start() {
  const hub = new MessageHub({ defaultSessionId: 'global' });
  app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }), disableGoalProcessing: true, disableWorktrees: true }, verbose: false });
  assert.notEqual(app.server.port, 8399);
  transport = new WebSocketClientTransport({ url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false, createSocket: url => createLocalSocket(url, join(run, 'data/local-rpc.credential')) });
  hub.registerTransport(transport); await transport.initialize();
  const call = (name: string, input: unknown = {}) => hub.request<any>('operation.invoke', { name, input });
  return { call, db: app.db.getDatabase() };
}
async function verify() {
  const { call, db } = await start();
  const sessionId = (await call('neo.open')).sessionId; assert(sessionId);
  const claim = () => app!.db.gateway.call(neoTodoRunnerWrites, 'claim', 'queued-step', Date.now());
  if (!seedRun) {
    const target = evidence.target as { ownerSessionId: string; goalId: string };
    assert.equal(target.ownerSessionId, sessionId);
    const persisted = new NeoAskTodoRepository(db);
    const afterRestart = await claim();
    evidence.afterRestart = afterRestart;
    assert.deepEqual(afterRestart, evidence.paused);
    assert.equal(persisted.getTodo('queued-step')?.startedAt, null);
    assert((await call('goal.session.update', { ...target, status: 'active' })).accepted);
    evidence.resumedAt = await until(() => persisted.getTodo('queued-step')?.startedAt, 'automatic dispatch after resume');
    assert(!(await claim()).ok);
    console.log('PASS queued goal worker claims: paused 0, restarted 0, resumed 1, duplicate 0');
    return;
  }
  const target = { verb: 'start', adapter: 'hyperneo', provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' } as const;
  const goal = new SessionGoalRepository(db).create(sessionId, { title: 'Ten paying users', doneTest: 'Ten invoices paid', summary: 'Three users pay.', sink: { id: 'neo.todo', settings: { target } } }, Date.now());
  const asks = new NeoAskTodoRepository(db);
  for (const id of ['open-ask', 'card-ask'])
    asks.openMatter({ id, projectId: null, sessionId, originMessageId: `m-${id}`, title: 'Ten paying users', request: 'Ten paying users', createdAt: Date.now() });
  asks.askQuestion(proposalQuestionId('card-ask'), 'card-ask', { text: 'Start it?', kind: 'yesno', options: null, multiple: false, noLabel: null, yesLabel: null }, Date.now());
  const seed = (id: string) => {
    db.prepare('INSERT INTO goal_steps (id, goal_id, title, done_when, instruction, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, goal.id, 'Price the paid plan', 'The pricing page lists the paid plan', 'Put the paid plan on the pricing page.', Date.now());
    return { stepId: id, goalId: goal.id, title: 'Price the paid plan', doneWhen: 'The pricing page lists the paid plan', instruction: 'Put the paid plan on the pricing page.', plan: false };
  };
  const step = (id: string) => db.prepare('SELECT status, working, note, outcome, handoff, report_revision AS revision FROM goal_steps WHERE id = ?').get(id) as Record<string, unknown>;
  const invoke = (name: string, input: unknown, caller: Parameters<typeof invokeOperation>[3]) => invokeOperation(app!.sessionManager.getOperationRegistry(), name, input, caller);
  const sink = (askId: string) => createNeoTodoSink({ askId, sessionId, target }, { invoke, todos: async (id) => asks.listTodos(id), startPlace: neoAskStartPlace(asks, new NeoTodoSessionRepository(db), neoTodoPolicies(db)) });

  assert(asks.linkMatterGoal('open-ask', goal.id, Date.now()));
  const s1 = seed('s1');
  const change = (status: string) => call('goal.session.update', { goalId: goal.id, ownerSessionId: sessionId, status });
  assert((await change('paused')).accepted);
  const paused = await sink('open-ask').submit(s1);
  evidence.pausedSubmit = paused;
  assert.equal(asks.listTodos('open-ask').length, 0, JSON.stringify(paused));
  assert('held' in paused && paused.held.startsWith('goal_inactive'), JSON.stringify(paused));
  assert((await change('active')).accepted);
  const resumed = await until(() => asks.listTodos('open-ask')[0], 'automatic submit on resume');
  const taken = { ref: resumed.id };
  console.log('PASS: paused created 0 todos, resume created 1 without manual submission');
  assert('ref' in taken, JSON.stringify(taken));
  const retried = await sink('open-ask').submit(s1);
  assert.deepEqual(retried, taken);
  assert.equal(asks.listTodos('open-ask').length, 1);
  const todo = (await call('neo.todo.read', { todoId: taken.ref }));
  evidence.submit = { taken, retried, todo };
  const failed = await until(() => step('s1').status === 'settled' && step('s1'), 'the failure report');
  assert.equal(failed.outcome, 'failed');
  assert(String(failed.handoff).includes('unsupported_model'), JSON.stringify(failed));
  evidence.failed = failed;

  asks.updateTodo(asks.getTodo(taken.ref)!, { state: 'removed', reason: 'The human dropped paid plans.' }, Date.now());
  const dropped = await until(() => step('s1').outcome === 'dropped' && step('s1'), 'the removal report');
  assert.equal(dropped.outcome, 'dropped');
  assert(String(dropped.handoff).includes('The human dropped paid plans.'), JSON.stringify(dropped));
  evidence.dropped = dropped;

  const held = await sink('card-ask').submit(seed('s2'));
  assert('held' in held && held.held.startsWith('ask_not_accepted'), JSON.stringify(held));
  assert.equal(asks.listTodos('card-ask').length, 0);
  evidence.held = held;
  evidence.reports = (db.prepare("SELECT payload FROM job_queue WHERE queue = 'neo.goal.step.report' ORDER BY created_at, rowid").all() as { payload: string }[]).map((row) => JSON.parse(row.payload));
  const resumeTarget = { ownerSessionId: sessionId, goalId: goal.id };
  assert((await call('goal.session.update', { ...resumeTarget, status: 'paused' })).accepted);
  const queued = seed('queued');
  const item = asks.addTodo('queued-step', 'open-ask', {
    approvedAt: Date.now(), dependsOn: [], title: queued.title, doneWhen: queued.doneWhen,
    check: { pack: 'core', kind: 'goal_step', params: { stepId: queued.stepId, doneWhen: queued.doneWhen } },
    instruction: queued.instruction, named: null,
  }, Date.now());
  new NeoTodoSessionRepository(db).create(item.id, { verb: 'start', adapter: 'hyperneo', provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' });
  const pausedClaim = await claim();
  evidence.paused = pausedClaim;
  assert.equal(pausedClaim.ok, false, 'paused goal allowed a queued worker to start');
  assert.match(pausedClaim.reason, /^goal_inactive:/);
  assert.equal(asks.getTodo(item.id)?.startedAt, null);
  evidence.target = resumeTarget;
  console.log(`PASS the Neo todo sink added one todo per step, held on an unanswered card, and the daemon's job processor carried the todo's failed start and its removal onto the step. ${run}/evidence/goal-sink.json`);
}
try {
  await verify();
} finally {
  writeFileSync(receipt, JSON.stringify(evidence, null, 2));
  await transport?.close(); await app?.cleanup();
}
