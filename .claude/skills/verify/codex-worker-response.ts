import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NEO_DRIVER_REFRESH } from '../../../packages/daemon/src/lib/neo/driver-refresh.ts';
import { neoRemainingKey } from '../../../packages/daemon/src/lib/neo/todo-remaining.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { neoPlanCheckWrites } from '../../../packages/daemon/src/storage/repositories/neo-plan-check-worker.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { recordTodoRole } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));

const workspace = join(run, 'project');
const codexHome = join(run, 'home/.codex');
for (const dir of [workspace, codexHome, join(run, 'evidence')]) mkdirSync(dir, { recursive: true });
for (const name of ['codex', 'claude', 'gh', 'open', 'ps'])
  writeFileSync(join(run, 'bin', name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

const ref = { adapter: 'codex-desktop', id: 'synthetic-worker' };
const root = `neo:${crypto.randomUUID()}`;
const rollout = join(run, 'rollout.jsonl');
const base = Date.now() - 60_000;
const latest = base + 20_000;
const clientId = crypto.randomUUID();
const instruction = 'Check the synthetic release.';
const finalReply = 'The synthetic release is ready.';
const row = (at: number, type: string, payload: object) =>
  JSON.stringify({ timestamp: new Date(at).toISOString(), type, payload }) + '\n';
const turn = (at: number, id: string, reply: string, client?: string) =>
  row(at, 'event_msg', { type: 'task_started', turn_id: id }) +
  row(at + 1, 'response_item', {
    type: 'message',
    id: `msg_${id}`,
    role: 'user',
    content: [{ type: 'input_text', text: instruction }],
  }) +
  row(at + 2, 'event_msg', {
    type: 'item_completed',
    turn_id: id,
    item: {
      type: 'UserMessage',
      id: `item-${id}`,
      client_id: client,
      content: [{ type: 'text', text: instruction }],
    },
  }) +
  row(at + 3, 'event_msg', { type: 'task_complete', turn_id: id, last_agent_message: reply });
const humanTurn = turn(base + 10_000, 'human', 'This reply belongs to the human.');
const workerTurn = turn(base + 15_000, 'worker', finalReply, clientId);
const laterTurn = turn(base + 20_000, 'later', 'A later reply also belongs to the human.');
writeFileSync(rollout, humanTurn);

const codex = new Database(join(codexHome, 'state_5.sqlite'));
codex.exec(
  'CREATE TABLE projects (id TEXT PRIMARY KEY,name TEXT,updated_at_ms INTEGER); CREATE TABLE project_roots (project_id TEXT,position INTEGER,path TEXT); CREATE TABLE threads (id TEXT PRIMARY KEY,name TEXT,title TEXT,first_user_message TEXT,cwd TEXT,source TEXT,archived INTEGER,updated_at_ms INTEGER,rollout_path TEXT,git_branch TEXT)'
);
codex.prepare("INSERT INTO projects VALUES ('project','Synthetic',1)").run();
codex.prepare("INSERT INTO project_roots VALUES ('project',0,?)").run(workspace);
codex
  .prepare("INSERT INTO threads VALUES (?,'Synthetic worker','','',?,'vscode',0,?,?,NULL)")
  .run(ref.id, workspace, latest, rollout);

const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
  },
  verbose: false,
});
const evidence: Record<string, unknown> = {};
try {
  await app.spaceRuntimeService.ready();
  const db = app.db.getDatabase();
  const store = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  const now = new Date().toISOString();
  await app.db.createSession({
    id: root, title: 'Synthetic Neo', workspacePath: workspace, createdAt: now, lastActiveAt: now,
    status: 'active', config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const askId = crypto.randomUUID();
  store.openMatter({
    id: askId, projectId: null, sessionId: root, originMessageId: null,
    title: 'Check release', request: instruction, createdAt: base,
  });
  const todo = store.addTodo(crypto.randomUUID(), askId, {
    title: 'Check release', doneWhen: 'The worker returns a response.', instruction,
    check: { pack: 'core', kind: 'worker_response', params: {} }, named: null, approvedAt: base,
  }, base);
  const target = { verb: 'start', adapter: ref.adapter } as const;
  sessions.bind(todo.id, ref, base);
  sessions.recordDispatch({
    todoId: todo.id, askId, ref, target, observed: {}, keepIdentity: false, startedAt: base,
    sent: {
      inputBefore: base, opening: instruction,
      delivery: { delivered: false, queuedSubmissionId: 'queued-input', clientMessageId: clientId },
    },
  });
  store.updateTodo(todo, { state: 'doing', startedAt: base }, base);
  recordTodoRole(db, todo.id, 'do', ref);
  const plan = new neoPlanCheckWrites.Repository(db);
  plan.recordAsked(todo.id, {
    at: base, key: neoRemainingKey(todo), input: null, doer: `${ref.adapter}:${ref.id}`,
  });
  plan.recordRemaining({ todoId: todo.id }, {
    report: { at: base + 1, session: `${ref.adapter}:${ref.id}`, items: [] },
  });

  const mcp = createOperationMcpHandler(
    () => app.sessionManager.getOperationRegistry(),
    () => ({ role: 'neo', sessionId: root })
  );
  const invoke = async (name: string, input: object) => {
    const reply = await mcp({ name, input });
    return JSON.parse((reply.content[0] as { text: string }).text);
  };
  const refresh = async () => {
    const job = app.jobQueue.enqueue({ queue: NEO_DRIVER_REFRESH, payload: { scope: 'neo' }, runAt: Date.now() });
    const deadline = performance.now() + 15_000;
    while (performance.now() < deadline) {
      const current = app.jobQueue.getJob(job.id)!;
      if (current.status === 'completed') return;
      assert.notEqual(current.status, 'dead', JSON.stringify(current));
      await Bun.sleep(25);
    }
    throw new Error('Driver refresh did not complete');
  };

  await refresh();
  evidence.before = store.getTodo(todo.id);
  assert.equal(store.getTodo(todo.id)?.report, null);
  const refused = await invoke('neo.todo.done', { todoId: todo.id });
  evidence.refused = refused;
  assert.match(refused.reason, /^check_unmet:/);

  writeFileSync(rollout, humanTurn + workerTurn + laterTurn);
  codex.prepare('UPDATE threads SET updated_at_ms = ? WHERE id = ?').run(latest + 3, ref.id);
  await refresh();
  const after = store.getTodo(todo.id);
  evidence.after = after;
  assert.equal((await invoke('work.status', { ref })).value?.status, 'done');
  assert.equal(after?.report, `Agent: ${finalReply}`);
  assert.equal(after.state, 'done');
  assert.equal(after.evidence, 'The worker returned a response.');
  console.log('PASS: 1 unrelated reply refused, 1 queued Codex reply accepted');
} finally {
  await app.cleanup();
  codex.close();
  writeFileSync(join(run, 'evidence/codex-worker-response.json'), JSON.stringify(evidence, null, 2));
}
