import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { sessionEventSubmission } from '../../../packages/daemon/src/lib/external-events/session-event-delivery.ts';
import { neoSessionQuestionNote } from '../../../packages/daemon/src/lib/neo/session-watch.ts';
import {
  createNeoOperations,
  createNeoService,
} from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const evidence = join(run, 'evidence');
const project = join(run, 'project');
const codexHome = join(run, 'home/.codex');
for (const dir of [evidence, project, codexHome, join(run, 'data'), join(run, 'bin')])
  mkdirSync(dir, { recursive: true });
for (const name of ['gh', 'open', 'codex'])
  writeFileSync(join(run, 'bin', name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

const stamp = () => new Date().toISOString();
const line = (type: string, payload: object, at = stamp()) =>
  `${JSON.stringify({ timestamp: at, type, payload })}\n`;
const heard = (text: string, at?: string) =>
  line(
    'response_item',
    { type: 'message', id: crypto.randomUUID(), role: 'user', content: [{ type: 'input_text', text }] },
    at
  );
const said = (text: string) =>
  line('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const ask = (callId: string, title: string, options: string[]) =>
  line('response_item', {
    type: 'function_call',
    name: 'request_user_input_async',
    call_id: callId,
    arguments: JSON.stringify({ questions: [{ title, options }] }),
  }) +
  line('response_item', { type: 'function_call_output', call_id: callId, output: '{"accepted":true}' });
const answer = (callId: string, text: string) =>
  heard(
    `<send_user_message_question_reply>\n${JSON.stringify([
      { questionItemId: JSON.stringify(['request_user_input_async', callId, 0]), answer: text },
    ])}\n</send_user_message_question_reply>`
  );
const started = (turn: string) => line('event_msg', { type: 'task_started', turn_id: turn });
const completed = (turn: string, text: string) =>
  line('event_msg', { type: 'task_complete', turn_id: turn, last_agent_message: text });

const codex = new Database(join(codexHome, 'state_5.sqlite'));
codex.exec(
  'CREATE TABLE projects (id TEXT PRIMARY KEY,name TEXT,updated_at_ms INTEGER); CREATE TABLE project_roots (project_id TEXT,position INTEGER,path TEXT); CREATE TABLE threads (id TEXT PRIMARY KEY,name TEXT,title TEXT,first_user_message TEXT,cwd TEXT,source TEXT,archived INTEGER,updated_at_ms INTEGER,rollout_path TEXT,git_branch TEXT)'
);
codex.prepare("INSERT INTO projects VALUES ('p','synthetic',1)").run();
codex.prepare("INSERT INTO project_roots VALUES ('p',0,?)").run(project);
const rollouts: Record<string, string> = {};
const thread = (id: string) => {
  rollouts[id] = join(run, `data/${id}.jsonl`);
  const old = new Date(Date.now() - 20 * 60_000).toISOString();
  writeFileSync(rollouts[id], started(`${id}-0`) + heard('Do the work', old) + completed(`${id}-0`, 'Working.'));
  codex
    .prepare("INSERT INTO threads VALUES (?,?,'','',?,'vscode',0,?,?,NULL)")
    .run(id, id, project, Date.now(), rollouts[id]);
  return { adapter: 'codex-desktop', id };
};
const write = (id: string, text: string) => {
  appendFileSync(rollouts[id], text);
  codex.prepare('UPDATE threads SET updated_at_ms = ? WHERE id = ?').run(Date.now(), id);
};

const config = getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') });
const app = await createDaemonApp({ config, verbose: false });
const service = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
const results: Record<string, unknown> = {};
const told = () =>
  app.db
    .getJobQueueRepo()
    .listActiveByPayload('mailbox', { 'to.sessionId': 'synthetic-neo' })
    .map((job) => String(job.payload.message.message.content));
try {
  assert(![8399, 8499].includes(app.server.port));
  await app.jobProcessor.stop();
  await app.spaceRuntimeService.ready();
  const db = app.db.getDatabase();
  await app.db.createSession({
    id: 'synthetic-neo',
    title: 'Neo',
    workspacePath: project,
    createdAt: stamp(),
    lastActiveAt: stamp(),
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: {},
  } as never);
  new NeoRepository(db).reserveBinding({ sessionId: 'synthetic-neo', projectId: null, kind: 'neo' });
  const store = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  const registry = app.sessionManager.getOperationRegistry();
  const neoRegistry = createOperationRegistry(createNeoOperations(service));
  const neo = { source: 'mcp', sessionId: 'synthetic-neo', role: 'neo' } as const;
  const op = async <T = Record<string, unknown>>(name: string, input: unknown): Promise<T> => {
    const outcome = await invokeOperation(
      name.startsWith('neo.') ? neoRegistry : registry,
      name,
      input,
      neo as never
    );
    assert.equal(outcome.kind, 'completed', `${name}: ${JSON.stringify(outcome)}`);
    return (outcome as { value: T }).value;
  };
  const status = async (ref: { adapter: string; id: string }) =>
    (await op<{ ok: boolean; value: Record<string, unknown> }>('work.status', { ref })).value;
  const refresh = async () => {
    await service.refreshDriverWork();
    await new Promise((done) => setTimeout(done, 5));
  };
  const onTodo = (ref: { adapter: string; id: string }, title: string) => {
    const askId = crypto.randomUUID();
    store.openMatter({
      id: askId,
      sessionId: 'synthetic-neo',
      projectId: null,
      originMessageId: null,
      title,
      request: title,
      createdAt: Date.now(),
    });
    const todo = store.addTodo(
      crypto.randomUUID(),
      askId,
      { title, doneWhen: 'Done', instruction: 'Do the work', check: null, named: null },
      Date.now()
    );
    sessions.bind(todo.id, ref, Date.now() - 1);
    sessions.recordStartedAt(todo.id, Date.now() - 1);
    store.updateTodo(todo, { state: 'doing', startedAt: Date.now() - 1 }, Date.now());
    return todo.id;
  };

  const live = thread('codex-live');
  const unlinked = thread('codex-unlinked');
  await refresh();
  const unlinkedQuestion = 'Where should the draft go?';
  const progress = 'The draft is ready.';
  await service.attention(
    { kind: 'worker.report', subject: { type: 'session', id: 'synthetic-worker' }, since: Date.now(),
      facts: { kind: 'done', text: progress } },
    Date.now()
  );
  assert(!told().some((text) => text.includes(progress)), 'progress waits for a round');
  await new Promise((done) => setTimeout(done, 10));
  write(
    unlinked.id,
    started('unlinked') +
      ask('pick_draft', unlinkedQuestion, ['Inbox', 'Archive']) +
      completed('unlinked', 'Asked.')
  );
  assert.equal((await status(unlinked)).status, 'needs_you');
  await refresh();
  await refresh();
  const notice = service.sessionNotices.find(({ ref }) => ref.id === unlinked.id);
  assert(notice?.question);
  const messageUuid = `neo-session-question:${notice.key}:${notice.at}`;
  const { key, fingerprint } = sessionEventSubmission({
    sessionId: 'synthetic-neo',
    messageUuid,
    text: neoSessionQuestionNote(notice),
    mode: 'immediate',
  });
  const questionMessages = told().filter((text) => text.includes(unlinkedQuestion));
  results.unlinked = { questionMessages, messageUuid, daemonPort: app.server.port };
  assert.equal(questionMessages.length, 1, 'Neo is woken once for the session question');
  assert(questionMessages[0].startsWith('# Neo attention round'));
  assert(questionMessages[0].includes(progress), 'the question wakes Neo with held progress');
  assert.match(questionMessages[0], /Options: Inbox; Archive/);
  assert.match(questionMessages[0], /neo\.question\.ask \{kind:relay,session:/);
  const jobs = app.db.getJobQueueRepo();
  const round = jobs.listActiveByPayload('mailbox', { 'to.sessionId': 'synthetic-neo' })
    .find((job) => String(job.payload.message.message.content).includes(unlinkedQuestion));
  assert(round);
  assert.deepEqual(
    jobs.submissionReceipt(key, fingerprint),
    { kind: 'enqueued', id: round.payload.id },
    'the original notice identity resolves to the committed round'
  );

  const ref = thread('codex-asks');
  const todoId = onTodo(ref, 'Codex asks');
  await refresh();
  write(ref.id, started('t1') + said('Checking.') + ask('call_ship', 'Ship it?', ['Yes', 'Later']) + completed('t1', 'Asked.'));

  const asked = await status(ref);
  assert.equal(asked.status, 'needs_you');
  assert.equal(asked.waitingFor, 'Ship it?');
  assert.deepEqual(
    (({ id, text, actions }) => ({ id, text, actions }))(asked.turnQuestion as Record<string, unknown>),
    { id: 'call_ship', text: 'Ship it?', actions: ['Yes', 'Later'] }
  );
  results.status = { status: asked.status, waitingFor: asked.waitingFor, turnQuestion: asked.turnQuestion };

  await refresh();
  await refresh();
  const notes = told().filter((text) => text.includes('Ship it?'));
  assert.equal(notes.length, 1, `Neo hears the question once: ${JSON.stringify(told())}`);
  assert.match(notes[0], /Options: Yes; Later/);
  results.neoNote = notes[0];

  const relayed = await op<{ ok: boolean; reason?: string; question: { id: string } }>(
    'neo.question.ask',
    { kind: 'relay', todoId, text: 'Ship it?', options: ['Yes', 'Later'] }
  );
  assert(relayed.ok, JSON.stringify(relayed));
  const card = store.getQuestion(relayed.question.id)!;
  assert.equal(card.state, 'open');
  assert.equal(card.sourceSession?.id, ref.id);
  const held = store.getTodo(todoId)!;
  assert.equal(held.state, 'blocked');
  results.relay = { card: card.state, todo: held.state, blockedBy: held.blockedBy };

  write(ref.id, started('t2') + answer('call_ship', 'Yes') + said('Shipping.') + completed('t2', 'Shipped.'));
  await refresh();
  const after = await status(ref);
  assert.equal(after.status, 'done');
  assert.equal(after.turnQuestion, undefined);
  const retired = store.getQuestion(relayed.question.id)!;
  assert.notEqual(retired.state, 'open', 'the card retires once Codex records the answer');
  results.retired = { status: after.status, card: retired.state, todo: store.getTodo(todoId)?.state };

  write(live.id, started('t3') + ask('call_live', 'Pick one', ['A', 'B']));
  const running = await op('work.status', { ref: live });
  results.midTurn = running;
  assert.equal(running.reason, 'busy', 'without a live peer the open turn stays unconfirmed');

  results.verified = true;
  console.log('PASS: session question wakes one attention round with held progress and a receipt; linked question card retires on answer');
} finally {
  writeFileSync(join(evidence, 'observed.json'), JSON.stringify(results, null, 2));
  codex.close();
  await service.dispose();
  await app.cleanup();
}
