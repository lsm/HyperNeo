process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { QueryOptionsBuilder } from '../../../packages/daemon/src/lib/agent/query-options-builder.ts';
import { request } from 'node:http';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { sessionDoorPath } from '../../../packages/daemon/src/lib/messaging/session-door.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
mkdirSync(join(run, 'evidence'), { recursive: true });
mkdirSync(join(run, 'bin'), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
process.env.PATH = `${join(run, 'bin')}:${process.env.PATH}`;
const workerTool = 'mcp__hyperneo-operations__report';
const sdkProgress = 'Synthetic SDK report completed.';
const doorProgress = 'Synthetic progress is ready to review.';
let sender: string;
let sentFromSdk = false;
let sdkAcknowledged = false;
const coordinatorBodies: string[] = [];
let requests = 0;
const model = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
  if (new URL(request.url).pathname !== '/v1/messages') return Response.json({ data: [], has_more: false });
  const body = await request.json();
  writeFileSync(join(run, `evidence/model-${++requests}.json`), JSON.stringify(body, null, 2));
  const tools = body.tools ?? [];
  const worker = tools.some((tool: { name: string }) => tool.name === workerTool);
  const send = worker && !sentFromSdk;
  if (send) sentFromSdk = true;
  if (worker && JSON.stringify(body.messages).includes('Report received.')) sdkAcknowledged = true;
  if (!worker && tools.some((tool: { name: string }) => tool.name === 'mcp__hyperneo-operations__invoke'))
    coordinatorBodies.push(JSON.stringify(body));
  const start = { id: `msg_${requests}`, type: 'message', role: 'assistant', content: [], model: 'claude-sonnet-4-6', stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } };
  const events = [
    ['message_start', { type: 'message_start', message: start }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: send
      ? { type: 'tool_use', id: 'toolu_synthetic_report', name: workerTool, input: {} }
      : { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: send
      ? { type: 'input_json_delta', partial_json: JSON.stringify({ kind: 'done', text: sdkProgress }) }
      : { type: 'text_delta', text: 'Synthetic report triage.' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: send ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }],
    ['message_stop', { type: 'message_stop' }],
  ];
  return new Response(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
} });
process.env.HYPERNEO_USE_DEV_PROXY = '1';
process.env.VERIFY_MOCK_PORT = String(model.port);
const build = QueryOptionsBuilder.prototype.build;
QueryOptionsBuilder.prototype.build = async function (...args) {
  const options = await build.apply(this, args);
  return { ...options, env: { ...options.env, ENABLE_TOOL_SEARCH: 'false' }, sandbox: { enabled: false } };
};
const config = {
  ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  disableWorktrees: true,
};
const app = await createDaemonApp({ config, verbose: false });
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
    call.end(JSON.stringify({ sender, name: 'message.send', input }));
  });
  receipts.push({ name: 'session-door:message.send', result });
  assert.equal(result.kind, 'completed', JSON.stringify(result));
  return result.value as { kind: string; mailboxId: string; messageId: string; files?: { byteLength: number; sha256: string }[] };
}
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const { servers } = await rpc('rpc:mcp.registry.list', {});
  for (const server of servers) await rpc('rpc:mcp.registry.setEnabled', { id: server.id, enabled: false });
  await rpc('rpc:providers.create', { params: { providerId: 'anthropic', displayName: 'Loopback', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 }, credentials: { apiKey: 'sk-devproxy-test-key' } });
  const root = (await rpc('neo.open', {})).sessionId;
  assert(root);
  const db = app.db.getDatabase();
  const workspace = join(run, 'workspace');
  mkdirSync(workspace);
  sender = (await rpc('rpc:session.create', {
    title: 'Synthetic worker',
    workspacePath: workspace,
    worktreeMode: 'direct',
    config: { provider: 'anthropic', model: 'sonnet', thinkingLevel: 'off' },
  })).sessionId;
  assert(sender);
  const store = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  store.openMatter({ id: 'synthetic-ask', sessionId: root, projectId: null, originMessageId: null, title: 'Synthetic plan', request: 'Build', createdAt: 1 });
  const ref = { adapter: 'hyperneo', id: sender };
  const todo = store.addTodo('synthetic-todo', 'synthetic-ask', { title: 'Build', approvedAt: 1, doneWhen: 'Built', instruction: 'Stay quiet. No routine progress pings.', check: null, named: null }, 1);
  sessions.create(todo.id, { verb: 'start', adapter: 'hyperneo', place: { machine: 'test', name: 'Synthetic' } });
  sessions.recordRef(todo.id, ref, 2);
  store.updateTodo(todo, { state: 'doing', startedAt: 2 }, 2);
  const input = { to: root, from: 'session:untrusted', kind: 'blocked', text: 'Original worker blocker', question: { todoId: todo.id, title: 'Choose a destination', options: ['Staging', 'Production'], language: 'en' } };
  const done = { to: root, kind: 'done', text: doorProgress };
  const progress = await workerSend(done);
  const wakes = () => app.db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': root });
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify({
    progress, standaloneMail: wakes().length, daemonPort: app.server.port, modelPort: model.port,
  }, null, 2));
  assert.equal(progress.kind, 'accepted');
  assert.equal(wakes().length, 0, 'a done report must wait for the attention round');
  assert.deepEqual(await workerSend(done), progress);

  app.jobProcessor.start();
  await rpc('rpc:message.send', { sessionId: sender, content: 'Emit the synthetic report.' });
  const result = db.prepare("SELECT 1 FROM sdk_messages WHERE session_id = ? AND message_type = 'result'");
  const workerDeadline = Date.now() + 45_000;
  while (!result.get(sender) && Date.now() < workerDeadline) await Bun.sleep(50);
  await app.jobProcessor.stop();
  assert(result.get(sender), 'worker SDK turn completed');
  assert(sentFromSdk && sdkAcknowledged, 'typed SDK report tool returned an acknowledgment');
  assert.equal(wakes().length, 0, 'SDK done report must also wait for the attention round');

  const first = await workerSend(input);
  assert.equal(first.kind, 'accepted');
  assert.deepEqual(await workerSend({ ...input, text: 'Repeat the same question' }), first);
  assert.deepEqual(store.listQuestions(todo.askId), []);
  assert.equal(store.getTodo(todo.id)?.blockedBy, null);
  const timeline = db.prepare(
    'SELECT text, report_kind FROM neo_session_messages WHERE message_id = ?'
  );
  assert.deepEqual(timeline.get(progress.messageId), { text: done.text, report_kind: 'done' });
  assert.deepEqual(timeline.get(first.messageId), { text: input.text, report_kind: 'blocked' });
  assert.equal(wakes().length, 1, 'the P1 request must admit one round for both reports');
  const wake = wakes()[0];
  app.jobProcessor.start();
  const deadline = Date.now() + 45_000;
  while ((coordinatorBodies.length === 0 || app.db.getJobQueueRepo().getJob(wake.id)?.status !== 'completed') && Date.now() < deadline)
    await Bun.sleep(50);
  await app.jobProcessor.stop();
  assert.equal(coordinatorBodies.length, 1);
  assert.equal(app.db.getJobQueueRepo().getJob(wake.id)?.status, 'completed');
  for (const expected of [
    'Neo attention round', input.question.title, done.text, sdkProgress, input.text,
    'neo.question.ask with kind relay', sender,
  ])
    assert(coordinatorBodies[0].includes(expected), expected);
  assert(!coordinatorBodies[0].includes('session:untrusted'));
  assert.deepEqual(await workerSend(input), first);
  assert.equal(wakes().length, 0);
  const nextQuestion = {
    ...input,
    text: 'A second decision is needed.',
    question: { ...input.question, title: 'Choose a region' },
  };
  const next = await workerSend(nextQuestion);
  assert.equal(next.kind, 'accepted');
  assert.equal(wakes().length, 1);
  app.db.getJobQueueRepo().markDead(wakes()[0].id, 'Synthetic undelivered round');
  const replacement = await workerSend(nextQuestion);
  assert.equal(replacement.kind, 'accepted');
  assert.notDeepEqual(replacement, next);
  assert.deepEqual(await workerSend(nextQuestion), replacement);
  assert.equal(wakes().length, 1);
  const image = {
    type: 'image',
    source: {
      type: 'base64',
      media_type: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=',
    },
  };
  const imageReport = {
    sessionId: root,
    kind: 'blocked',
    message: { type: 'user', parent_tool_use_id: null, message: { content: [image] } },
  };
  const imageReceipt = await workerSend(imageReport);
  assert.equal(imageReceipt.kind, 'accepted');
  assert.deepEqual(await workerSend(imageReport), imageReceipt);
  const imageRound = wakes().find((job) => JSON.stringify(job.payload).includes(image.source.data));
  assert(imageRound, 'the attention round retains the original image-only attachment');
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify({
    receipts, modelTurns: coordinatorBodies.length, sdkAcknowledged, consumedRound: wake.id, replacement, imageReceipt, imageRound: imageRound.id, daemonPort: app.server.port, modelPort: model.port,
  }, null, 2));
  console.log('PASS: door receipts and worker SDK acknowledgment, one Neo SDK round, no human card');
} finally {
  await app.cleanup();
  model.stop(true);
  QueryOptionsBuilder.prototype.build = build;
  writeFileSync(join(run, 'evidence/cleanup.json'), JSON.stringify({ stopped: true }));
}
