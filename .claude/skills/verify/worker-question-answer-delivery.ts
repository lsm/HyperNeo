process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { QueryOptionsBuilder } from '../../../packages/daemon/src/lib/agent/query-options-builder.ts';
import { request } from 'node:http';
import { sessionDoorPath } from '../../../packages/daemon/src/lib/messaging/session-door.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
mkdirSync(join(run, 'evidence'), { recursive: true });
mkdirSync(join(run, 'bin'), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
process.env.PATH = `${join(run, 'bin')}:${process.env.PATH}`;
let modelTurns = 0;
const realNow = Date.now;
const coordinatorBodies: string[] = [];
let requests = 0;
const model = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
  if (new URL(request.url).pathname !== '/v1/messages') return Response.json({ data: [], has_more: false });
  const body = await request.json();
  writeFileSync(join(run, `evidence/model-${++requests}.json`), JSON.stringify(body, null, 2));
  if (JSON.stringify(body.system).includes('You are Neo, talking with the human, coordinating work.')) { modelTurns++; coordinatorBodies.push(JSON.stringify(body)); }
  const start = { id: `msg_${requests}`, type: 'message', role: 'assistant', content: [], model: 'claude-sonnet-4-6', stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } };
  const events = [
    ['message_start', { type: 'message_start', message: start }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Synthetic blocker triage.' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }],
    ['message_stop', { type: 'message_stop' }],
  ];
  return new Response(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
} });
const modelPort = model.port;
process.env.HYPERNEO_USE_DEV_PROXY = '1';
process.env.VERIFY_MOCK_PORT = String(modelPort);
process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${modelPort}`;
const build = QueryOptionsBuilder.prototype.build;
QueryOptionsBuilder.prototype.build = async function (...args) {
  return { ...await build.apply(this, args), sandbox: { enabled: false } };
};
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
async function workerSend(input: unknown) {
  const result = await new Promise<{ kind: string; value?: unknown }>((resolve, reject) => {
    const call = request({ socketPath: sessionDoorPath(), path: '/', method: 'POST', agent: false, headers: { authorization: `Bearer ${readLocalCredential()}`, 'content-type': 'application/json', connection: 'close' } }, (response) => {
      let body = '';
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
      });
    });
    call.on('error', reject);
    call.end(JSON.stringify({ sender: 'synthetic-worker', name: 'message.send', input }));
  });
  receipts.push({ name: 'session-door:message.send', result });
  assert.equal(result.kind, 'completed', JSON.stringify(result));
  return result.value as { kind: string; mailboxId: string; messageId: string; files?: { byteLength: number; sha256: string }[] };
}
async function until(check: () => boolean | Promise<boolean>, message: string) {
  const end = Date.now() + 45000;
  while (!(await check()) && Date.now() < end) await Bun.sleep(100);
  assert(await check(), message);
}
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const { servers } = await rpc('rpc:mcp.registry.list', {});
  for (const server of servers) await rpc('rpc:mcp.registry.setEnabled', { id: server.id, enabled: false });
  await rpc('rpc:providers.create', { params: { providerId: 'anthropic', displayName: 'Loopback', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 }, credentials: { apiKey: 'sk-devproxy-test-key' } });
  const root = (await rpc('neo.open', {})).sessionId;
  await app.db.createSession({ id: 'synthetic-worker', title: 'Synthetic worker', workspacePath: join(run, 'workspace'), createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: { model: 'claude-sonnet-4-6', provider: 'anthropic', maxTokens: 8192, temperature: 1 }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  let store = new NeoAskTodoRepository(app.db.getDatabase());
  const links = new NeoTodoSessionRepository(app.db.getDatabase());
  const ref = { adapter: 'hyperneo', id: 'synthetic-worker' };
  store.openMatter({ id: 'synthetic-ask', sessionId: root, projectId: null, originMessageId: null, title: 'Synthetic plan', request: 'Build', createdAt: Date.now() });
  const todo = store.addTodo('synthetic-todo', 'synthetic-ask', { title: 'Build', doneWhen: 'Built', instruction: 'Stay quiet except blockers.', check: null, named: null }, Date.now());
  links.create(todo.id, { verb: 'start', adapter: 'hyperneo', place: { machine: 'test', name: 'Synthetic' } });
  links.recordRef(todo.id, ref, Date.now());
  store.updateTodo(todo, { state: 'doing', startedAt: Date.now() }, Date.now());
  const neo = (name: string, input: unknown) =>
    invokeOperation(app.sessionManager.getOperationRegistry(), name, input, {
      source: 'mcp', role: 'neo', sessionId: root,
    });
  const report = async (title: string) => {
    const options = ['Staging', 'Production'];
    const result = await workerSend({ to: root, kind: 'blocked', text: 'Need a decision', question: { todoId: todo.id, title, options, language: 'en' } });
    assert.equal(result.kind, 'accepted');
    const relay = await neo('neo.question.ask', { kind: 'relay', todoId: todo.id, text: title, options });
    assert(relay.kind === 'completed' && (relay.value as { ok: boolean }).ok, JSON.stringify(relay));
    const card = store.listQuestions(todo.askId).find((question) => question.state === 'open');
    assert(card, 'Neo must relay the worker report as an open card');
    const step = store.getTodo(todo.id);
    assert.equal(step?.state, 'blocked');
    assert.equal(step?.blockedBy, 'waiting');
    assert.deepEqual(step.wait, { since: card.createdAt });
    return card;
  };
  const secondCard = (id: string) => store.askQuestion(id, todo.askId, {
    text: 'Keep the previous deployment available?', kind: 'reply', options: null, multiple: false,
    noLabel: null, yesLabel: null, todos: [todo.id],
  }, Date.now());
  const workerAnswers = (text: string) => app.db.getSDKMessageRepo().getUserMessages(ref.id)
    .filter(({ content }) => content.includes('[worker-answer:') && content.includes(`"${text}"`));
  const refresh = () => app.jobQueue.enqueue({ queue: 'neo.work.driver.refresh', payload: { scope: 'neo' }, runAt: Date.now() });
  const question = await report('Choose a destination');
  const other = secondCard('synthetic-second-card');
  const answer = await rpc('neo.question.answer', { questionId: question.id, answer: ['Staging'] });
  assert.equal(answer.ok, true);
  let button = await rpc('neo.question.get', { questionId: question.id });
  writeFileSync(join(run, 'evidence/button.json'), JSON.stringify({ button, todo: store.getTodo(todo.id) }, null, 2));
  assert.equal(button.answerDelivery[0].state, 'pending');
  assert.equal(button.answerDelivery[0].receipt, null);
  assert.equal(store.getTodo(todo.id)?.blockedBy, 'waiting');
  assert.equal(workerAnswers(question.text).length, 0);
  assert.equal((await rpc('neo.question.answer', { questionId: other.id, answer: 'Yes' })).ok, true);
  assert.equal(store.getTodo(todo.id)?.state, 'doing');
  assert.equal(workerAnswers(question.text).length, 0);
  refresh();
  app.jobProcessor.start();
  await until(() => workerAnswers(question.text).length === 1, 'refresh must send the deferred answer once');
  app.jobQueue.enqueue({ queue: 'neo.work.driver.refresh', payload: { scope: 'neo' }, runAt: Date.now() });
  await until(async () => (await rpc('neo.question.get', { questionId: question.id })).answerDelivery[0].state === 'accepted', 'the button answer must be confirmed by refresh');
  button = await rpc('neo.question.get', { questionId: question.id });
  assert.equal(store.getTodo(todo.id)?.state, 'doing');
  await until(() => app.db.getSDKMessageRepo().getUserSendStatus(ref.id, button.answerDelivery[0].receipt) === 'consumed', 'the worker SDK must consume the button answer');
  const buttonNote = workerAnswers(question.text)[0]?.content;
  assert(buttonNote?.includes('The human pressed Staging on the card'), `worker button note: ${buttonNote}`);
  assert(buttonNote.split('\n').includes(`Question ${question.id}. Verify with: hyperneo question ${question.id}`));
  await Bun.sleep(1000);
  await app.jobProcessor.stop();
  const chatQuestion = await report('Choose a preview');
  const requestId = crypto.randomUUID();
  const input = { sessionId: root, requestId, content: 'Use preview build 42.', replyTo: { kind: 'question', id: chatQuestion.id } };
  assert.equal((await rpc('neo.message.send', input)).ok, true);
  const recordedChat = await neo('neo.question.recordReply', { questionId: chatQuestion.id, messageId: requestId });
  assert(recordedChat.kind === 'completed' && (recordedChat.value as { ok: boolean }).ok, JSON.stringify(recordedChat));
  const pendingChat = await rpc('neo.question.get', { questionId: chatQuestion.id });
  assert.equal(pendingChat.answerDelivery[0].state, 'pending');
  assert.equal(pendingChat.question.answerProvenance.words, 'Use preview build 42.');
  app.jobProcessor.start();
  await until(() => links.inputs.list(todo.id).some((input) => input.message.includes(`[worker-answer:${pendingChat.answerDelivery[0].receipt}]`) && input.outcome && 'ref' in input.outcome), 'the chat answer must obtain native admission');
  app.jobQueue.enqueue({ queue: 'neo.work.driver.refresh', payload: { scope: 'neo' }, runAt: Date.now() });
  await until(async () => (await rpc('neo.question.get', { questionId: chatQuestion.id })).answerDelivery[0].state === 'accepted', 'the chat answer must be confirmed by refresh');
  const chat = await rpc('neo.question.get', { questionId: chatQuestion.id });
  assert.equal(chat.answerDelivery[0].answeredBy, 'chat');
  assert.equal(store.getTodo(todo.id)?.state, 'doing');
  await until(() => app.db.getSDKMessageRepo().getUserSendStatus(ref.id, chat.answerDelivery[0].receipt) === 'consumed', 'the worker SDK must consume the chat answer');
  const chatNote = workerAnswers(chatQuestion.text)[0]?.content;
  assert(chatNote?.includes('The human replied in chat') && chatNote.includes('Use preview build 42.'), `worker chat note: ${chatNote}`);
  assert(chatNote.split('\n').includes(`Question ${chatQuestion.id}. Verify with: hyperneo question ${chatQuestion.id}`));
  await Bun.sleep(1000);
  await app.jobProcessor.stop();
  const source = store.getQuestion(question.id)!.sourceSession!;
  const restartQuestion = store.askQuestion(crypto.randomUUID(), todo.askId, {
    text: 'Confirm the next destination', kind: 'reply', options: null, multiple: false,
    noLabel: null, yesLabel: null, todoId: todo.id, sourceSession: source,
  }, Date.now());
  store.questionAnswers.bind(restartQuestion.id, todo.id, source);
  const restartOther = secondCard('synthetic-restart-card');
  assert.equal((await rpc('neo.question.answer', { questionId: restartQuestion.id, answer: 'Production' })).ok, true);
  assert.equal((await rpc('neo.question.answer', { questionId: restartOther.id, answer: 'Yes' })).ok, true);
  const beforeRestart = await rpc('neo.question.get', { questionId: restartQuestion.id });
  assert.equal(beforeRestart.answerDelivery[0].state, 'pending');
  assert.equal(beforeRestart.answerDelivery[0].receipt, null);
  assert.equal(store.getTodo(todo.id)?.state, 'doing');
  assert.equal(workerAnswers(restartQuestion.text).length, 0);
  refresh();
  await app.cleanup();
  app = await createDaemonApp({ config, verbose: false });
  await app.spaceRuntimeService.ready();
  store = new NeoAskTodoRepository(app.db.getDatabase());
  app.jobProcessor.start();
  const restartedLinks = new NeoTodoSessionRepository(app.db.getDatabase());
  await until(() => restartedLinks.inputs.list(todo.id).some(({ message, outcome }) =>
    message.includes('[worker-answer:') && message.includes(`"${restartQuestion.text}"`) && outcome && 'ref' in outcome
  ), 'the recovered answer must obtain native admission');
  app.jobQueue.enqueue({ queue: 'neo.work.driver.refresh', payload: { scope: 'neo' }, runAt: Date.now() });
  await until(async () => (await rpc('neo.question.get', { questionId: restartQuestion.id })).answerDelivery[0].state === 'accepted', 'restart must deliver the unclaimed route through the saved refresh job');
  const recovered = await rpc('neo.question.get', { questionId: restartQuestion.id });
  await until(() => app.db.getSDKMessageRepo().getUserSendStatus(ref.id, recovered.answerDelivery[0].receipt) === 'consumed', 'the recovered answer must reach the worker SDK');
  const replyNote = workerAnswers(restartQuestion.text)[0]?.content;
  assert(replyNote?.includes('The human submitted the reply on the card.'));
  assert(replyNote.split('\n').includes(`Question ${restartQuestion.id}. Verify with: hyperneo question ${restartQuestion.id}`));
  assert.equal(recovered.question.answer, 'Production');
  await Bun.sleep(1000);
  await app.jobProcessor.stop();
  const resolvedQuestion = await report('Choose a recovery region');
  assert(store.retireQuestion(resolvedQuestion, 'The plan specifies staging.', null, Date.now()));
  app.db.getDatabase().prepare('UPDATE neo_questions SET answer = ?, answered_at = ? WHERE id = ?')
    .run(JSON.stringify(['Staging']), Date.now(), resolvedQuestion.id);
  refresh();
  app.jobProcessor.start();
  await until(() => restartedLinks.inputs.list(todo.id).some(({ message, outcome }) =>
    message.includes(`Neo resolved "${resolvedQuestion.text}"`) && outcome && 'ref' in outcome
  ), 'the historical Neo resolution must obtain native admission');
  refresh();
  await until(async () => (await rpc('neo.question.get', { questionId: resolvedQuestion.id })).answerDelivery[0].state === 'accepted', 'the historical Neo resolution must reach the worker');
  const resolved = await rpc('neo.question.get', { questionId: resolvedQuestion.id });
  assert.equal(resolved.answerDelivery[0].answeredBy, 'agent');
  await until(() => app.db.getSDKMessageRepo().getUserSendStatus(ref.id, resolved.answerDelivery[0].receipt) === 'consumed', 'the worker SDK must consume the Neo resolution');
  const neoNote = workerAnswers(resolvedQuestion.text)[0]?.content;
  assert(neoNote?.includes('Neo resolved "Choose a recovery region": 1 (Staging). The plan specifies staging.'), `worker Neo note: ${neoNote}`);
  await Bun.sleep(1000);
  await app.jobProcessor.stop();
  assert.equal((await rpc('neo.message.send', input)).ok, true);
  assert.equal((await rpc('neo.question.answer', { questionId: question.id, answer: ['Production'] })).ok, false);
  const delivered = [button, chat, recovered, resolved].map((read) => read.answerDelivery[0]);
  const counts = delivered.map((route) => app.db.getDatabase().prepare("SELECT COUNT(*) AS count FROM sdk_messages WHERE session_id = ? AND sdk_uuid = ? AND message_type = 'user'").get(ref.id, route.receipt));
  assert(counts.every((row) => row.count === 1), JSON.stringify(counts));
  assert.equal(store.getTodo(todo.id)?.state, 'doing');
  assert(coordinatorBodies.some((body) => body.includes('The human answered') && body.includes('Staging')));
  const unanswered = await report('Choose a rollout window');
  const continued = await neo('neo.todo.continue', { todoId: todo.id, message: 'Use the rollout window in the release plan.' });
  assert(continued.kind === 'completed' && (continued.value as { ok: boolean }).ok, JSON.stringify(continued));
  app.jobProcessor.start();
  await until(async () => (await rpc('neo.question.get', { questionId: unanswered.id })).question.state === 'retired', 'continuing the worker must retire its unanswered card');
  await app.jobProcessor.stop();
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify({ receipts, button, buttonNote, chat, chatNote, beforeRestart, recovered, replyNote, resolved, neoNote, delivered, counts, todo: store.getTodo(todo.id), modelTurns }, null, 2));
  console.log(`PASS: named the question for button, chat and submitted replies; consumed ${counts.length} answers once each`);
} finally {
  const ownPort = app.server.port;
  await app.cleanup();
  model.stop(true);
  QueryOptionsBuilder.prototype.build = build;
  Date.now = realNow;
  for (const port of [ownPort, modelPort]) {
    const probe = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response('closed listener check') });
    probe.stop(true);
  }
  for (const name of ['data', 'home', 'tmp', 'bin', 'workspace']) rmSync(join(run, name), { recursive: true, force: true });
  writeFileSync(join(run, 'evidence/cleanup.json'), JSON.stringify({ stopped: true, temporaryDataDeleted: true, listenersClosed: true }));
}

process.exit(0);
