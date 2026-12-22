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
  todos.openMatter({ id: 'start-window-ask', title: 'Synthetic start window', request: 'Prove a stuck follow-up fails', sessionId: root, projectId: null, originMessageId: null, createdAt: at });
  const todo = todos.addTodo('never-started-todo', 'start-window-ask', { title: 'never-started-todo', doneWhen: 'Observed', instruction: 'Synthetic step', check: null, named: null, approvedAt: at, dependsOn: [] }, at);
  sessions.create(todo.id, { verb: 'start', adapter: 'hyperneo' });
  const inputId = await app.db.gateway.call(workerInputWrites, 'accept', { todoId: todo.id, message: 'Please address the review (never-started-todo)', continuation: true }, selectSendOrigin({}, caller), caller);
  const outcome = () => (db().prepare('SELECT outcome FROM work_delivery_inputs WHERE id = ?').get(inputId) as { outcome: string | null }).outcome;
  const wake = () => db().prepare("UPDATE job_queue SET run_at = 0 WHERE queue = 'worker_input' AND status = 'pending'").run();
  wake();
  await new Promise((done) => setTimeout(done, 1500));
  evidence.beforeWindow = { outcome: outcome(), jobs: app.jobQueue.listJobs({ queue: 'worker_input' }).map((job) => ({ status: job.status, error: job.error })) };
  assert.equal(outcome(), null, 'the input still waits inside the start window');
  assert(!messages().some((text) => text.includes('did not start')), 'no notice inside the start window');
  db().prepare('UPDATE work_delivery_inputs SET accepted_at = accepted_at - ?').run(31 * 60_000);
  wake();
  await until(() => !!outcome(), 'the aged input fails');
  const failure = JSON.parse(outcome()!) as { failure: string; notSent?: boolean };
  evidence.failure = failure;
  assert.equal(failure.notSent, true);
  assert.match(failure.failure, /did not start within 30 minutes/);
  await until(() => app.jobQueue.listJobs({ queue: 'worker_input' }).every((job) => job.status === 'completed'), 'the input job settles');
  const held = () => (db().prepare("SELECT payload FROM job_queue WHERE queue = 'neo_notes' AND status = 'pending'").all() as { payload: string }[]).map((row) => JSON.parse(row.payload) as { origin: string; to: { sessionId: string }; neoAttention?: { kind: string; subject: { id: string } }; message: { message: { content: string } } });
  await until(() => held().some((note) => note.neoAttention?.kind === 'todo.input_failed'), 'Neo holds the failure note');
  const note = held().find((note) => note.neoAttention?.kind === 'todo.input_failed')!;
  evidence.note = note;
  assert.equal(note.to.sessionId, root);
  assert.equal(note.neoAttention!.subject.id, todo.id);
  assert.equal(note.message.message.content, `Input for its worker ("Please address the review (never-started-todo)"): ${failure.failure}`);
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
