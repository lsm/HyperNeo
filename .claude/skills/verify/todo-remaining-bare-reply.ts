import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createNeoService } from '../../../packages/daemon/src/lib/neo/packs/runtime.ts';
import { gatewayFor } from '../../../packages/daemon/src/storage/db-gateway/db-gateway.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { registerOperationMcpTools } from '../../../packages/daemon/src/lib/operations/mcp-server.ts';
import { todoWorkerReportTarget } from '../../../packages/daemon/src/lib/desktop/opt-in.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { neoTodoRunnerWrites } from '../../../packages/daemon/src/storage/repositories/neo-todo-runner-state.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { workerInputWrites } from '../../../packages/daemon/src/storage/repositories/worker-input-worker.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'])
  assert(!process.env[key]);
const folder = join(run, 'project');
const result = join(run, 'result.txt');
mkdirSync(join(run, 'evidence'), { recursive: true });
mkdirSync(folder);
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: folder }),
    disableWorktrees: true,
  },
  verbose: false,
});
const observed: Record<string, unknown>[] = [];
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const db = app.db.getDatabase();
  const store = new NeoAskTodoRepository(db);
  const registry = app.sessionManager.getOperationRegistry();
  const owner = 'neo:00000000-0000-4000-8000-000000000558';
  const timestamp = new Date().toISOString();
  const session = db.prepare('INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)');
  for (const id of [owner, 'doer', 'stranger'])
    session.run(id, id, 'general', folder, timestamp, timestamp, 'active', '{}', '{}');
  new NeoRepository(db).reserveBinding({ sessionId: owner, kind: 'neo', projectId: null });
  store.openMatter({ id: 'ask', projectId: null, sessionId: owner, originMessageId: null, title: 'Lanes', request: 'Carry out the plan', createdAt: 1 });
  const lane = store.addTodo('lane', 'ask', { approvedAt: 1, title: 'Lane', doneWhen: 'First PR merged', check: { pack: 'core', kind: 'evidence', params: { path: result } }, instruction: 'Ship the lane as several PRs', named: null }, 1);
  store.updateTodo(lane, { state: 'doing', startedAt: 2 }, 2);
  const ref = { adapter: 'hyperneo', id: 'doer' };
  new NeoTodoSessionRepository(db).create('lane', { verb: 'send', ref });
  db.prepare("UPDATE neo_todo_sessions SET ref = ? WHERE todo_id = 'lane'").run(JSON.stringify(ref));
  db.prepare("INSERT INTO neo_todo_roles (todo_id, role, adapter, id, at) VALUES ('lane', 'do', 'hyperneo', 'doer', 2)").run();
  writeFileSync(result, 'First PR merged\n');

  const neo = createOperationMcpHandler(() => registry, () => ({ sessionId: owner, role: 'neo' }));
  const edit = async (step: string) => {
    const reply = await neo({ name: 'neo.todo.edit', input: { todoId: 'lane', done: 'met', evidence: 'PR merged' } });
    const value = JSON.parse(reply.content[0].text);
    const todo = store.getTodo('lane')!;
    const remaining = JSON.parse((db.prepare("SELECT remaining_json AS json FROM neo_todos WHERE id = 'lane'").get() as { json: string | null }).json ?? 'null');
    const inputs = db.prepare("SELECT id, message, outcome FROM work_delivery_inputs WHERE todo_id = 'lane' ORDER BY rowid").all() as { id: string; message: string; outcome: string | null }[];
    observed.push({ step, value, state: todo.state, blockedReason: todo.blockedReason, remaining, inputs: inputs.map(({ id, message, outcome }) => ({ id, message: message.slice(0, 120), outcome })) });
    return { value, todo, remaining, inputs };
  };
  const tools = new Map<string, (input: Record<string, unknown>) => Promise<{ content: { text: string }[] }>>();
  registerOperationMcpTools(
    (name, _description, _schema, call) => tools.set(name, call as never),
    () => registry,
    () => ({ sessionId: 'doer', role: 'direct_task_worker' }),
    undefined,
    'desktop',
    () => todoWorkerReportTarget(db, 'doer')
  );
  const answer = async (text: string, items?: string[]) => {
    await new Promise((done) => setTimeout(done, 5));
    const sent = await tools.get('report')!({ kind: 'done', text, ...(items && { remaining: items }) });
    assert.equal(sent.content[0].text, 'Report received.');
    await new Promise((done) => setTimeout(done, 5));
  };
  const gateway = gatewayFor(db);
  const run = gateway.run.bind(gateway) as (op: unknown, input: { method?: string }) => Promise<unknown>;
  let loseDelivery = false;
  let afterDecision: (() => Promise<void>) | null = null;
  let duringDelivery: (() => Promise<void>) | null = null;
  gateway.run = (async (op: unknown, input: { method?: string }) => {
    if (op === workerInputWrites && loseDelivery) {
      loseDelivery = false;
      return new Promise(() => {});
    }
    const value = await run(op, input);
    if (op === neoTodoRunnerWrites && afterDecision && (value as { remaining?: unknown }).remaining) {
      const reply = afterDecision;
      afterDecision = null;
      await reply();
    }
    if (op === workerInputWrites && duringDelivery) {
      const reply = duringDelivery;
      duringDelivery = null;
      await reply();
    }
    return value;
  }) as typeof gateway.run;
  const service = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
  const sweep = async (step: string) => {
    await service.todoRunner.refresh((message, error) => {
      throw new Error(`${message}: ${String(error)}`);
    });
    const todo = store.getTodo('lane')!;
    const inputs = db.prepare("SELECT message FROM work_delivery_inputs WHERE todo_id = 'lane' ORDER BY rowid").all() as { message: string }[];
    const told = (db.prepare("SELECT COUNT(*) AS n FROM job_queue WHERE queue = 'neo_notes' AND payload LIKE '%remaining_unanswered%'").get() as { n: number }).n;
    const remaining = (db.prepare("SELECT remaining_json AS json FROM neo_todos WHERE id = 'lane'").get() as { json: string | null }).json;
    observed.push({ step, state: todo.state, blockedReason: todo.blockedReason, questions: inputs.length, told, remaining });
    return { todo, inputs, told };
  };

  const clock = Date.now;
  const frozen = clock();
  Date.now = () => frozen;
  loseDelivery = true;
  const stopped = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
  void stopped.todoRunner.checkNow(['lane'], () => {});
  for (let wait = 0; loseDelivery && wait < 200; wait += 1) await new Promise((done) => setTimeout(done, 10));
  assert.equal(loseDelivery, false, 'the first delivery was interrupted');
  const restarted = await sweep('the daemon restarts before the question is delivered');
  assert.equal(restarted.inputs.length, 1, 'the question is sent after the restart');

  const first = await edit('check passed, doer asked');
  assert.match(first.value.reason, /^remaining_unreported:/);
  assert.equal(first.inputs.length, 1);

  const waiting = await sweep('no reply yet');
  assert.equal(waiting.inputs.length, 1);

  const unrelated = await invokeOperation(app.sessionManager.getOperationRegistry(), 'message.send', { to: owner, kind: 'done', text: 'Unrelated' }, { source: 'mcp', sessionId: 'stranger', role: 'direct_task_worker' });
  assert.equal(unrelated.kind, 'completed', JSON.stringify(unrelated));
  assert.equal((await sweep('another session replies done')).inputs.length, 1);

  store.updateTodo(store.getTodo('lane')!, { named: { routing: { automatic: true } } as never }, clock());
  const harder = await invokeOperation(app.sessionManager.getOperationRegistry(), 'message.send', { to: owner, kind: 'done', text: 'All of it is done; it needed a stronger line.', harder: 'lane' }, { source: 'mcp', sessionId: 'doer', role: 'direct_task_worker' });
  assert.match(JSON.stringify(harder), /accepted/);
  const again = await sweep('done reply without remaining');
  assert.equal(again.inputs.length, 2, 'the doer is asked again');
  assert.match(again.inputs[1].message, /had no remaining/);
  const open = await sweep('the second question is open, asked in the same millisecond');
  assert.equal(open.todo.state, 'doing', 'the first reply does not answer the second question');
  assert.equal(open.inputs.length, 2);
  Date.now = clock;

  await answer('Done, as I said.');
  const stuck = await sweep('second done reply without remaining');
  assert.equal(stuck.todo.state, 'blocked');
  assert.match(stuck.todo.blockedReason ?? '', /^remaining_unanswered:/);
  assert.equal(stuck.inputs.length, 2);
  assert(stuck.told > 0, 'Neo is told');
  const later = await sweep('later sweep');
  assert.equal(later.told, stuck.told, 'Neo is told once');
  assert.equal(later.inputs.length, 2);

  const continued = await neo({ name: 'neo.todo.continue', input: { todoId: 'lane', message: 'Reply with remaining.' } });
  assert.equal(JSON.parse(continued.content[0].text).ok, true, continued.content[0].text);
  new NeoTodoSessionRepository(db).completeFollowUp('lane', { ref, startedAt: Date.now() } as never, null, Date.now());
  const resumed = await sweep('Neo continues the todo and the message is delivered');
  assert.equal(resumed.todo.state, 'doing', 'the next check does not block it again');
  assert.equal(resumed.told, stuck.told);
  assert.equal(resumed.inputs.length, 3);

  await answer('One PR is left.', ['next PR']);
  loseDelivery = true;
  const cut = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
  void cut.todoRunner.checkNow(['lane'], () => {});
  for (let wait = 0; loseDelivery && wait < 200; wait += 1) await new Promise((done) => setTimeout(done, 10));
  assert.equal(loseDelivery, false, 'the follow-up delivery was interrupted');
  afterDecision = () => answer('One more PR.', ['last PR']);
  const resent = await sweep('a restart interrupted the follow-up; an answer arrives as it is resent');
  assert.equal(resent.inputs.length, 4);
  assert.match(resent.inputs[3].message, /Continue with: next PR/);
  assert.equal(afterDecision, null);
  duringDelivery = () => answer('Merged 2 PRs.', []);
  const more = await sweep('that answer counts; the final one arrives while the follow-up is sent');
  assert.equal(more.inputs.length, 5);
  assert.match(more.inputs[4].message, /Continue with: last PR/);
  assert.equal(duringDelivery, null);
  const done = await sweep('the answer sent during delivery closes the todo');
  assert.equal(done.todo.state, 'done');
  assert.equal(done.todo.report, 'Merged 2 PRs.');
  console.log('PASS: interrupted question and follow-up resent; another session ignored; same-millisecond retry kept apart; replies sent around delivery counted; a harder reply without remaining counted; blocked and told Neo once, continue kept it going');
} catch (error) {
  observed.push({ error: String(error) });
  throw error;
} finally {
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(observed, null, 2));
  await Promise.race([app.cleanup(), new Promise((done) => setTimeout(done, 10_000))]);
}
process.exit(process.exitCode ?? 0);
