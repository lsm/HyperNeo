process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, appendFileSync, existsSync, chmodSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { syntheticCodexDesktop } from './codex-desktop-peer.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { createNeoWorkerQuestionWriter } from '../../../packages/daemon/src/lib/neo/question-operations.ts';
import { feedCodexFiles } from '../../../packages/daemon/src/lib/drivers/codex-feed.ts';

const args = process.argv.slice(2);
const mode = args.length > 1 ? args[0] : 'past';
assert(['past', 'future'].includes(mode));
const run = resolve(args.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
mkdirSync(join(run, 'evidence'), { recursive: true });
mkdirSync(join(run, 'bin'), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n');
chmodSync(join(run, 'bin/gh'), 0o700);
process.env.PATH = `${join(run, 'bin')}:${process.env.PATH}`;
const codexHome = join(run, 'home/.codex');
mkdirSync(codexHome, { recursive: true });
const rollout = join(run, 'peer-rollout.jsonl');
writeFileSync(rollout, JSON.stringify({ type: 'session_meta', payload: { id: 'synthetic', cwd: join(run, 'workspace') } }) + '\n');
appendFileSync(rollout, JSON.stringify({
  type: 'event_msg',
  timestamp: new Date().toISOString(),
  payload: { type: 'task_complete', turn_id: 'prior-turn', last_agent_message: 'Waiting for a decision.' },
}) + '\n');
const native = new Database(join(codexHome, 'state_5.sqlite'));
native.exec(`CREATE TABLE threads (id TEXT, name TEXT, title TEXT, first_user_message TEXT, cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT);
CREATE TABLE projects (id TEXT, name TEXT, updated_at_ms INTEGER); CREATE TABLE project_roots (project_id TEXT, path TEXT);`);
native.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)').run('synthetic', 'Synthetic worker', '', '', join(run, 'workspace'), 'desktop', Date.now(), rollout);
native.close();
const peerInputs: string[] = [];
const delayed: string[] = [];
let loseReply = false;
const record = (text: string) => appendFileSync(rollout, JSON.stringify({ type: 'response_item', timestamp: new Date(Date.now() + (mode === 'past' ? -86400000 : 86400000)).toISOString(), payload: { type: 'message', role: 'user', id: crypto.randomUUID(), content: [{ type: 'input_text', text }] } }) + '\n');
const startPeer = () => syntheticCodexDesktop(run, {
  start: (request) => {
    const text = request.params.turnStart.request.input[0].text;
    peerInputs.push(text);
    if (loseReply) delayed.push(text); else record(text);
    return `accepted-${peerInputs.length}`;
  },
  dropReply: (method) => loseReply && method === 'thread-follower-start-turn',
});
let stopPeer: (() => Promise<void>) | undefined = await startPeer();
const config = getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') });
let app = await createDaemonApp({ config, verbose: false });
const receipts: unknown[] = [];
async function rpc(name: string, input: unknown) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'rpc.ts'), name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: String(app.server.port) }, stdout: 'pipe', stderr: 'inherit',
  });
  const result = JSON.parse(await new Response(child.stdout).text());
  assert.equal(await child.exited, 0);
  assert(!result.reply.error, JSON.stringify(result));
  receipts.push({ name, result });
  return result.reply.value ?? result.reply;
}
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  for (const id of ['synthetic-neo', 'synthetic-worker']) await app.db.createSession({
    id, title: id, workspacePath: join(run, 'workspace'), createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: { model: 'synthetic', queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  new NeoRepository(app.db.getDatabase()).reserveBinding({ sessionId: 'synthetic-neo', projectId: null, kind: 'neo' });
  const store = new NeoAskTodoRepository(app.db.getDatabase());
  const sessions = new NeoTodoSessionRepository(app.db.getDatabase());
  store.openMatter({ id: 'synthetic-ask', sessionId: 'synthetic-neo', projectId: null, originMessageId: null, title: 'Synthetic plan', request: 'Build', createdAt: 1 });
  const write = createNeoWorkerQuestionWriter(store, sessions, () => 'en', async (ref) => ({ ...ref, name: ref.id, label: ref.id, provider: 'Synthetic', link: null }));
  const seed = async (id: string, adapter: string, worker: string, daemon?: string) => {
    const todo = store.addTodo(id, 'synthetic-ask', { title: id, doneWhen: 'Done', instruction: null, check: null, named: null }, Date.now());
    const ref = { adapter, id: worker, ...(daemon ? { daemon } : {}) };
    sessions.bind(todo.id, ref, Date.now());
    store.updateTodo(todo, { state: 'doing', startedAt: Date.now() }, Date.now());
    const report = await write(ref, { todoId: todo.id, kind: 'blocked', title: 'Choose a destination', options: ['Staging', 'Production'], language: 'en', report: 'Need a destination' });
    assert(report.ok, JSON.stringify(report));
    return report.question;
  };
  const tick = async (queue: string) => {
    const db = app.db.getDatabase();
    db.prepare("UPDATE job_queue SET run_at = ? WHERE status = 'pending'").run(Date.now() + 3600000);
    db.prepare("UPDATE job_queue SET run_at = ? WHERE queue = ? AND status = 'pending'").run(Date.now(), queue);
    await app.jobProcessor.tick();
    await app.jobProcessor.stop();
  };
  const refuseBeforeDispatch = async () => {
    await stopPeer?.();
    stopPeer = undefined;
    writeFileSync(join(run, 'bin/ps'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });
  };
  const refresh = async () => {
    const db = app.db.getDatabase();
    await feedCodexFiles(db, [{ path: rollout, size: statSync(rollout).size, mtime: Math.floor(statSync(rollout).mtimeMs) }]);
    const job = app.jobQueue.enqueue({ queue: 'neo.work.driver.refresh', payload: { scope: 'neo' }, runAt: Date.now() });
    const deadline = Date.now() + 15000;
    while (app.jobQueue.getJob(job.id)?.status !== 'completed' && Date.now() < deadline) await Bun.sleep(25);
    assert.equal(app.jobQueue.getJob(job.id)?.status, 'completed', 'the driver refresh must run');
  };
  const first = await seed('target', 'codex-desktop', 'synthetic');
  assert.equal((await rpc('neo.question.answer', { questionId: first.id, answer: ['Staging'] })).ok, true);
  await tick('worker_input');
  await refresh();
  const immediate = await rpc('neo.question.get', { questionId: first.id });
  writeFileSync(join(run, 'evidence/immediate.json'), JSON.stringify(immediate, null, 2));
  assert.equal(immediate.answerDelivery[0].state, 'accepted', JSON.stringify({
    inputs: sessions.inputs.list('target'),
    jobs: app.jobQueue.listJobs({ queue: 'worker_input' }),
    peerInputs,
  }));
  assert.equal(store.getTodo('target')?.state, 'doing');
  const line = peerInputs[0]?.split('\n').find((text) => text.startsWith('Question '));
  assert.equal(line, `Question ${first.id}. Verify with: hyperneo question ${first.id}`);
  const questionId = line.split(' ').at(-1)!;
  const lookups = [];
  for (const [name, workerEnv] of [
    ['Codex', { CODEX_THREAD_ID: 'synthetic' }],
    ['Claude Desktop', { CLAUDE_CODE_SESSION_ID: crypto.randomUUID() }],
    ['HyperNeo', { HYPERNEO_SESSION_ID: 'synthetic-worker' }],
  ] as const) {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, '../../../packages/cli/main.ts'), 'question', questionId], {
      env: { ...process.env, ...workerEnv }, stdout: 'pipe', stderr: 'inherit',
    });
    const output = await new Response(child.stdout).text();
    const exitCode = await child.exited;
    assert.equal(exitCode, 0, `${name}: ${output}`);
    const read = JSON.parse(output);
    assert.equal(read.question.id, first.id);
    assert.equal(read.answeredByHuman, true);
    assert.deepEqual(read.question.answer, ['Staging']);
    lookups.push({ name, exitCode, read });
  }
  writeFileSync(join(run, 'evidence/worker-lookups.json'), JSON.stringify(lookups, null, 2));
  const next = async (title: string) => {
    const reported = await write({ adapter: 'codex-desktop', id: 'synthetic' }, { todoId: 'target', kind: 'blocked', title, options: ['Staging', 'Production'], language: 'en', report: 'Need another decision' });
    assert(reported.ok); return reported.question;
  };
  await refuseBeforeDispatch();
  const refusedQuestion = await next('Choose after a refused send');
  await rpc('neo.question.answer', { questionId: refusedQuestion.id, answer: ['Production'] });
  await tick('worker_input');
  await refresh();
  const refused = await rpc('neo.question.get', { questionId: refusedQuestion.id });
  assert.equal(refused.answerDelivery[0].state, 'pending');
  assert.equal(refused.answerDelivery[0].receipt, null, 'a definite pre-dispatch refusal must release its claim for retry');
  assert.equal(store.getTodo('target')?.state, 'doing');
  stopPeer = await startPeer();
  await refresh();
  await tick('worker_input');
  await refresh();
  const retried = await rpc('neo.question.get', { questionId: refusedQuestion.id });
  assert.equal(retried.answerDelivery[0].state, 'accepted');
  assert.equal(store.getTodo('target')?.state, 'doing');
  await refuseBeforeDispatch();
  const uncertainQuestion = await next('Choose the destination for this worker after the pending dependency is resolved'.padEnd(80, '?'));
  await rpc('neo.question.answer', { questionId: uncertainQuestion.id, answer: ['Staging'] });
  await tick('worker_input');
  await refresh();
  for (let index = 0; index < 60; index++) record(`Before dispatch ${index}`);
  await Bun.sleep(10);
  loseReply = true; stopPeer = await startPeer();
  await refresh();
  await tick('worker_input');
  await refresh();
  const attempted = store.questionAnswers.list(uncertainQuestion.id)[0] as { attemptedAt?: number };
  const uncertain = await rpc('neo.question.get', { questionId: uncertainQuestion.id });
  assert.equal(uncertain.answerDelivery[0].state, 'pending');
  assert.equal(peerInputs.length, 3);
  await app.cleanup();
  app = await createDaemonApp({ config, verbose: false });
  await app.spaceRuntimeService.ready(); await app.jobProcessor.stop();
  await refresh();
  const waiting = await rpc('neo.question.get', { questionId: uncertainQuestion.id });
  assert.equal(waiting.answerDelivery[0].state, 'pending');
  assert.equal(peerInputs.length, 3, 'restart must not blindly resend a lost acknowledgement');
  for (const text of delayed) record(text);
  for (let index = 0; index < 160; index++) record(`Subsequent unrelated input ${index}`);
  await refresh();
  const reconciled = await rpc('neo.question.get', { questionId: uncertainQuestion.id });
  const restartedStore = new NeoAskTodoRepository(app.db.getDatabase());
  const statusSince = await rpc('work.status', { ref: { adapter: 'codex-desktop', id: 'synthetic' }, since: Math.max(0, (attempted.attemptedAt ?? uncertain.answerDelivery[0].answeredAt) - 1) });
  const exactMarker = delayed[0].split('\n')[0];
  writeFileSync(join(run, 'evidence/reconciliation.json'), JSON.stringify({ mode, reconciled, status: await rpc('work.status', { ref: { adapter: 'codex-desktop', id: 'synthetic' } }), statusSince, peerInputs }, null, 2));
  assert(!statusSince.recentInputs?.some((input: { text: string }) => input.text.includes(exactMarker)), 'the old timestamp-bound view must not contain the accepted marker');
  assert.equal(reconciled.answerDelivery[0].state, 'accepted');
  assert.equal(restartedStore.getTodo('target')?.state, 'doing');
  await refresh();
  assert.equal(peerInputs.length, 3);
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify({ immediate, refused, retried, uncertain, waiting, reconciled, peerInputs, receipts, todo: restartedStore.getTodo('target') }, null, 2));
  console.log('PASS: external answers deliver once, retry a definite refusal, and reconcile lost acknowledgements after restart without resending');
} finally {
  await app.cleanup();
  await stopPeer?.();
  for (const name of ['data', 'home', 'tmp', 'bin', 'workspace', 'peer-rollout.jsonl']) rmSync(join(run, name), { recursive: true, force: true });
  writeFileSync(join(run, 'evidence/cleanup.json'), JSON.stringify({ stopped: true, temporaryDataDeleted: true }));
}
process.exit(0);
