import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { GOAL_STEP_SUBMIT } from '../../../packages/daemon/src/lib/goals/goal-round-admit.ts';
import { createNeoTodoSink, neoAskStartPlace } from '../../../packages/daemon/src/lib/neo/goal-sink.ts';
import { neoTodoPolicies } from '../../../packages/daemon/src/lib/neo/packs/todo-policies.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { JobQueueRepository } from '../../../packages/daemon/src/storage/repositories/job-queue-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
for (const name of ['data', 'bin', 'evidence', 'widgets']) mkdirSync(join(run, name), { recursive: true });
copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin/gh'));
process.env.PATH = `${join(run, 'bin')}:${process.env.PATH}`;
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
const hub = new MessageHub({ defaultSessionId: 'global' });
let transport: WebSocketClientTransport | undefined;
const evidence: Record<string, unknown> = {};
const until = async <T>(read: () => T | null | undefined | false, what: string): Promise<T> => {
  for (let i = 0; i < 150; i++) { const value = read(); if (value) return value; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error(`timed out waiting for ${what}`);
};
try {
  app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }), disableGoalProcessing: true, disableWorktrees: true }, verbose: false });
  assert.notEqual(app.server.port, 8399);
  transport = new WebSocketClientTransport({ url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false, createSocket: url => createLocalSocket(url, join(run, 'data/local-rpc.credential')) });
  hub.registerTransport(transport); await transport.initialize();
  const call = (name: string, input: unknown = {}) => hub.request<any>('operation.invoke', { name, input });
  const sessionId = (await call('neo.open')).sessionId; assert(sessionId);
  const target = { verb: 'start' as const, adapter: 'hyperneo', provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' };
  const created = await call('goal.session.create', { ownerSessionId: sessionId, title: 'Ship the widget installer', doneTest: 'The installer ships', planner: { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' }, sink: { id: 'neo.todo', settings: { target } } });
  assert(created.accepted, JSON.stringify(created));
  const goalId = created.goal.id as string;
  const db = app.db.getDatabase();
  const asks = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  asks.openMatter({ id: 'goal-ask', projectId: null, sessionId, originMessageId: 'm-goal-ask', title: 'Ship the widget installer', request: 'Ship the widget installer', createdAt: Date.now() });
  db.prepare('UPDATE neo_matters SET goal_id = ? WHERE id = ?').run(goalId, 'goal-ask');
  const seed = (id: string, title: string) => {
    db.prepare('INSERT INTO goal_steps (id, goal_id, title, done_when, instruction, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, goalId, title, `${title} is merged`, `Do: ${title}.`, Date.now());
    return { stepId: id, goalId, title, doneWhen: `${title} is merged`, instruction: `Do: ${title}.` };
  };
  const place = { machine: hostname(), name: 'widgets', folder: join(run, 'widgets'), remotes: ['https://github.com/example/widgets.git'] };
  const invoke = (name: string, input: unknown, caller: Parameters<typeof invokeOperation>[3]) => invokeOperation(app!.sessionManager.getOperationRegistry(), name, input, caller);
  const earlier = await createNeoTodoSink({ askId: 'goal-ask', sessionId, target: { ...target, place } }, { invoke, todos: async (id) => asks.listTodos(id), startPlace: neoAskStartPlace(asks, sessions, neoTodoPolicies(db)) }).submit(seed('s0', 'Installer plan'));
  assert('ref' in earlier, JSON.stringify(earlier));
  evidence.earlier = { ref: earlier.ref, target: sessions.get(earlier.ref) };

  seed('s1', 'Installer grace notices');
  new JobQueueRepository(db).enqueue({ queue: GOAL_STEP_SUBMIT, payload: { stepId: 's1' }, maxRetries: 5 });
  const step = await until(() => {
    const row = db.prepare('SELECT status, sink_ref AS sinkRef, outcome, handoff FROM goal_steps WHERE id = ?').get('s1') as { status: string; sinkRef: string | null; outcome: string | null; handoff: string | null };
    return (row.sinkRef || row.status !== 'open') && row;
  }, 'the daemon to hand step s1 to its sink');
  evidence.step = step;
  assert(step.sinkRef, `the goal's own sink refused the step: ${JSON.stringify(step)}`);
  const stored = sessions.get(step.sinkRef);
  evidence.target = stored;
  assert.equal(stored?.verb, 'start');
  assert.deepEqual(stored?.verb === 'start' ? stored.place : null, place);
  const todo = await call('neo.todo.read', { todoId: step.sinkRef });
  evidence.todo = todo;
  assert(todo.ok !== false, JSON.stringify(todo));
  console.log(`PASS the daemon handed a placeless goal step to Neo's todo sink and the todo starts in the place of the ask's earlier coding work (${place.remotes[0]}), not refused with place_required. ${run}/evidence/goal-sink-place.json`);
} finally {
  writeFileSync(join(run, 'evidence/goal-sink-place.json'), JSON.stringify(evidence, null, 2));
  await transport?.close(); await app?.cleanup();
}
