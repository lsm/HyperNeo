import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { hyperneoInputText } from '../../../packages/daemon/src/storage/repositories/hyperneo-work-detail-read.ts';
import { selectSendOrigin } from '../../../packages/daemon/src/lib/messaging/message-send.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { sdkMessageBodyAt } from '../../../packages/daemon/src/storage/repositories/sdk-message-body-read.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { workerInputWrites } from '../../../packages/daemon/src/storage/repositories/worker-input-worker.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });
const app = await createDaemonApp({
  config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true },
  verbose: false,
});
const root = 'neo:10000000-0000-4000-8000-000000013170';
const caller = { source: 'internal', role: 'neo', sessionId: root } as const;
const evidence: Record<string, unknown> = {};
const db = () => app.db.getDatabase();
const messages = () =>
  (db().prepare(`SELECT ${sdkMessageBodyAt('m.rowid')} AS body FROM sdk_messages m WHERE session_id=? AND message_type='user' ORDER BY seq`).all(root) as { body: string }[]).map((row) => hyperneoInputText(row.body));
const until = async (condition: () => boolean, label: string) => {
  const deadline = Date.now() + 20000;
  while (!condition() && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50));
  assert(condition(), label);
};
try {
  assert(![8399, 8499].includes(app.server.port));
  await app.db.createSession({ id: root, title: 'Synthetic Neo', workspacePath: run, createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  new NeoRepository(db()).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const todos = new NeoAskTodoRepository(db());
  const sessions = new NeoTodoSessionRepository(db());
  const at = Date.now();
  todos.openMatter({ id: 'refusal-ask', title: 'Synthetic refusal', request: 'Prove refused follow-ups', sessionId: root, projectId: null, originMessageId: null, createdAt: at });
  const follow = async (id: string, state: 'doing' | 'done') => {
    const ref = { adapter: 'hyperneo', id: crypto.randomUUID() };
    const todo = todos.addTodo(id, 'refusal-ask', { title: id, doneWhen: 'Observed', instruction: 'Synthetic step', check: null, named: null }, at);
    sessions.bind(todo.id, { ...ref, name: 'Missing worker', label: 'Missing worker', provider: 'Synthetic', link: null }, at);
    todos.updateTodo(todo, { state, startedAt: at }, at);
    const inputId = await app.db.gateway.call(workerInputWrites, 'accept', { todoId: todo.id, message: `Your check passed (${id})`, ref, continuation: true }, selectSendOrigin({}, caller), caller);
    return { id, ref, inputId };
  };
  const open = await follow('refused-open-todo', 'doing');
  const done = await follow('refused-done-todo', 'done');
  const archived = { adapter: 'hyperneo', id: crypto.randomUUID() };
  const neo = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
  evidence.noticeQueued = await neo.sendToRef(archived, 'synthetic-pr-notice', 'synthetic/repo#1 "Old change" was merged on head abc1234.');
  const notice = (db().prepare(`SELECT id FROM work_delivery_inputs WHERE json_extract(target, '$.ref.id') = ?`).get(archived.id) as { id: string }).id;
  const outcome = (inputId: string) => (db().prepare('SELECT outcome FROM work_delivery_inputs WHERE id = ?').get(inputId) as { outcome: string | null }).outcome;
  await until(() => !!outcome(open.inputId) && !!outcome(done.inputId) && !!outcome(notice), 'all inputs are refused');
  await until(() => app.jobQueue.listJobs({ queue: 'worker_input' }).every((job) => job.status === 'completed'), 'all refusals settle');
  evidence.noticeRefusal = JSON.parse(outcome(notice)!).failure;
  const refusal = JSON.parse(outcome(open.inputId)!).failure as string;
  evidence.refusal = refusal;
  await until(() => messages().some((text) => text.startsWith('# Neo attention round')), 'the attention round reaches Neo');
  const round = messages().find((text) => text.startsWith('# Neo attention round'))!;
  evidence.round = round;
  assert.match(round, new RegExp(`## P2 · Progress[\\s\\S]*### todo ${open.id}\\n- Input for worker hyperneo ${open.ref.id} \\("Your check passed \\(${open.id}\\)"\\): `));
  assert(round.includes(refusal));
  assert(!messages().some((text) => text.includes(done.id) || text.includes(done.ref.id)), 'the finished todo refusal is dropped');
  assert(!messages().some((text) => text.includes(archived.id) || text.includes('Old change')), 'the daemon notice refusal never reaches Neo');
  assert(!messages().some((text) => !text.startsWith('# Neo attention round') && text.includes(refusal)), 'the refusal never arrives as a bare turn');
  evidence.messages = messages();
  evidence.passed = true;
  console.log('PASS');
} catch (error) {
  evidence.error = String(error);
  evidence.messages = messages();
  throw error;
} finally {
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
  await app.cleanup();
}
