import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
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
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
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
const until = async <T>(read: () => T | null | undefined, what: string): Promise<T> => {
  for (let i = 0; i < 100; i++) { const value = read(); if (value) return value; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error(`timed out waiting for ${what}`);
};
try {
  app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }), disableGoalProcessing: true, disableWorktrees: true }, verbose: false });
  assert.notEqual(app.server.port, 8399);
  transport = new WebSocketClientTransport({ url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false, createSocket: url => createLocalSocket(url, join(run, 'data/local-rpc.credential')) });
  hub.registerTransport(transport); await transport.initialize();
  const call = (name: string, input: unknown = {}) => hub.request<any>('operation.invoke', { name, input });
  const sessionId = (await call('neo.open')).sessionId; assert(sessionId);
  const db = app.db.getDatabase();
  const goal = new SessionGoalRepository(db).create(sessionId, { title: 'Ten paying users', doneTest: 'Ten invoices paid', summary: 'Three users pay.' }, Date.now());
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
  const sink = (askId: string) => createNeoTodoSink({ askId, sessionId, target: { verb: 'start', adapter: 'hyperneo', provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' } }, { invoke, todos: async (id) => asks.listTodos(id), startPlace: neoAskStartPlace(asks, new NeoTodoSessionRepository(db), neoTodoPolicies(db)) });

  const s1 = seed('s1');
  const taken = await sink('open-ask').submit(s1);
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
  console.log(`PASS the Neo todo sink added one todo per step, held on an unanswered card, and the daemon's job processor carried the todo's failed start and its removal onto the step. ${run}/evidence/goal-sink.json`);
} finally {
  writeFileSync(join(run, 'evidence/goal-sink.json'), JSON.stringify(evidence, null, 2));
  await transport?.close(); await app?.cleanup();
}
