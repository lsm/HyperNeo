import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { connectCodexAppServer } from '../../../packages/daemon/src/lib/drivers/codex-app-server.ts';
import { neoFolder } from '../../../packages/daemon/src/lib/neo/folder.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { WorkDeliveryInputRepository } from '../../../packages/daemon/src/storage/repositories/work-delivery-input-repository.ts';
import { codexStatePath } from '../../../packages/daemon/src/storage/codex-desktop-read.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';

const [codexCommand, runText] = process.argv.slice(2);
assert(codexCommand?.startsWith('/') && runText);
const run = resolve(runText);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
process.env.CODEX_CLI_PATH = codexCommand;
const codexHome = join(run, 'home/.codex');
const project = join(run, 'project');
for (const dir of [join(codexHome, 'app-server-control'), project, join(run, 'evidence'), join(run, 'bin')])
  mkdirSync(dir, { recursive: true });
for (const [name, code] of [['gh', 1], ['ps', 0], ['open', 2]] as const)
  writeFileSync(join(run, 'bin', name), `#!/bin/sh\nexit ${code}\n`, { mode: 0o700 });
assert.equal(spawnSync('git', ['init', '-q', '--initial-branch=dev'], { cwd: project }).status, 0);

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const until = async (what: string, ready: () => boolean | Promise<boolean>) => {
  const deadline = performance.now() + 100_000;
  while (!(await ready())) {
    assert(performance.now() < deadline, `timed out: ${what}`);
    await sleep(50);
  }
};

const marker = (text: string) => /(?:FIRST|SLOW|OLD|NEXT|HUMAN)-\d/.exec(text)?.[0] ?? text.slice(0, 80);
const asked: string[] = [];
const model = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => (body += chunk));
  request.on('end', () => {
    const input = (JSON.parse(body || '{}').input ?? []) as {
      role?: string;
      content?: { text?: string }[];
    }[];
    const text = input.filter((item) => item.role === 'user').at(-1)?.content?.at(-1)?.text ?? '';
    asked.push(marker(text));
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (marker(text).startsWith('SLOW-')) return response.flushHeaders();
    const item = {
      type: 'message',
      id: `m${asked.length}`,
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'ok', annotations: [] }],
    };
    const reply = {
      id: `r${asked.length}`,
      object: 'response',
      created_at: 1,
      status: 'completed',
      model: 'synthetic',
      output: [item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    };
    const events: [string, object][] = [
      ['response.created', { response: { ...reply, status: 'in_progress', output: [] } }],
      ['response.output_item.added', { output_index: 0, item }],
      ['response.output_item.done', { output_index: 0, item }],
      ['response.completed', { response: reply }],
    ];
    events.forEach(([type, data], index) =>
      response.write(
        `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: index, ...data })}\n\n`
      )
    );
    response.end();
  });
});
await new Promise<void>((done) => model.listen(0, '127.0.0.1', done));
const modelPort = (model.address() as { port: number }).port;
writeFileSync(
  join(codexHome, 'config.toml'),
  `model = "gpt-5.5"
model_reasoning_effort = "medium"
model_provider = "synthetic"
approval_policy = "never"
sandbox_mode = "danger-full-access"
[model_providers.synthetic]
name = "Synthetic"
base_url = "http://127.0.0.1:${modelPort}/v1"
wire_api = "responses"
requires_openai_auth = false
`
);
const socket = join(codexHome, 'app-server-control/app-server-control.sock');
const codex = spawn(codexCommand, ['app-server', '--listen', `unix://${socket}`], {
  env: { ...process.env, CODEX_HOME: codexHome },
  stdio: ['ignore', 'ignore', 'pipe'],
});
let codexLog = '';
codex.stderr.on('data', (chunk) => (codexLog += chunk));
const codexDone = new Promise((done) => codex.once('exit', done));

const evidence: Record<string, unknown> = {};
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let other: Awaited<ReturnType<typeof connectCodexAppServer>> | undefined;
try {
  await until('Codex app-server socket', () => existsSync(socket));
  other = await connectCodexAppServer(socket);
  const { thread } = (await other.call('thread/start', { cwd: project })) as {
    thread: { id: string };
  };
  const ref = { adapter: 'codex-desktop', id: thread.id };
  const call = (method: string, params: object = {}) =>
    other!.call(method, { threadId: thread.id, ...params });
  const turns = async () =>
    ((await call('thread/turns/list', { limit: 50 })) as { data: { id: string; status: string }[] })
      .data;
  const held = async () =>
    ((await call('thread/queue/list')) as { data: { input: { text: string }[] }[] }).data.map(
      (item) => marker(item.input[0].text)
    );
  const idle = async () => (await turns()).every((turn) => turn.status !== 'inProgress');
  await call('turn/start', { input: [{ type: 'text', text: 'FIRST-0' }] });
  await until('first turn', async () => asked.length === 1 && (await idle()));

  const state = new Database(codexStatePath(process.env.HOME!));
  state
    .prepare('UPDATE threads SET updated_at_ms = ? WHERE id = ?')
    .run(Date.now() - 3_600_000, thread.id);
  state.close();

  app = await createDaemonApp({
    config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    verbose: false,
  });
  await app.spaceRuntimeService.ready();
  const db = app.db.getDatabase();
  const sessionId = 'neo:10000000-0000-4000-8000-000000000004';
  const now = new Date().toISOString();
  await app.db.createSession({
    id: sessionId,
    title: 'Synthetic Neo',
    workspacePath: neoFolder(),
    createdAt: now,
    lastActiveAt: now,
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: {
      messageCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalCost: 0,
      toolCallCount: 0,
    },
  });
  new NeoRepository(db).reserveBinding({ sessionId, kind: 'neo', projectId: null });
  new NeoAskTodoRepository(db).openMatter({
    id: 'synthetic-ask',
    projectId: null,
    sessionId,
    originMessageId: 'neo-track:synthetic-ask',
    title: 'Synthetic follow-ups',
    sourcePlan: null, goal: false,
    request: 'Follow up on a stopped Codex worker',
    createdAt: 1,
  });
  const handler = createOperationMcpHandler(
    () => app!.sessionManager.getOperationRegistry(),
    () => ({ sessionId, role: 'neo' })
  );
  const replies: unknown[] = [];
  evidence.replies = replies;
  const invoke = async (name: string, input: unknown) => {
    const reply = await handler({ name, input: withTodoOperationWork(name, input) });
    const result = JSON.parse((reply.content[0] as { text: string }).text);
    replies.push({ name, result });
    return result;
  };
  const receipt = (text: string) => {
    const row = db
      .prepare('SELECT outcome FROM work_delivery_inputs WHERE instr(message, ?) > 0')
      .get(text) as { outcome: string | null } | null;
    return row?.outcome ? JSON.parse(row.outcome) : null;
  };
  const times = (text: string) => asked.filter((seen) => seen === text).length;

  const added = await invoke('neo.todo.add', {
    plan: false,
    after: [],
    askId: 'synthetic-ask',
    title: 'Stopped worker',
    doneWhen: 'Follow-ups run once',
    check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'missing-proof') } },
    instruction: 'SLOW-1',
    target: { verb: 'send', ref, provider: 'openai', model: 'gpt-5.5', effort: 'medium' },
  });
  assert.equal(added.ok, true, JSON.stringify(added));
  const todoId = added.todo.id;
  await until('SLOW-1 runs', () => times('SLOW-1') === 1 && receipt('SLOW-1') !== null);
  const inputs = new WorkDeliveryInputRepository(db);
  const queueEarlier = async (message: string) => {
    const clientMessageId = crypto.randomUUID();
    const id = await inputs.accept(todoId, sessionId, { verb: 'send', ref }, message, Date.now());
    const { queuedSubmission } = (await call('thread/queue/add', {
      clientUserMessageId: clientMessageId,
      input: [{ type: 'text', text: message }],
    })) as { queuedSubmission: { id: string } };
    const delivery = {
      delivered: false,
      queuedSubmissionId: queuedSubmission.id,
      clientMessageId,
    };
    await inputs.recordOutcome(id, { ref, queued: true, delivery }, Date.now());
  };
  await queueEarlier('OLD-1');
  await queueEarlier('OLD-2');
  assert.deepEqual(await held(), ['OLD-1', 'OLD-2']);
  const waited = await invoke('neo.todo.wait', {
    todoId,
    reason: 'Wait a moment',
    reviewAt: Date.now() + 3_600_000,
  });
  assert.equal(waited.ok, true, JSON.stringify(waited));
  await until('the wait interrupts the turn', idle);
  await sleep(2000);
  evidence.heldAfterWait = await held();
  const before = (await turns()).length;
  const continued = await invoke('neo.todo.continue', { todoId, message: 'NEXT-1' });
  assert.equal(continued.ok, true, JSON.stringify(continued));
  await until('NEXT-1 receipt', () => receipt('NEXT-1') !== null);
  await sleep(4000);
  evidence.afterWait = {
    asked: [...asked],
    newTurns: (await turns()).length - before,
    held: await held(),
    receipts: Object.fromEntries(['OLD-1', 'OLD-2', 'NEXT-1'].map((text) => [text, receipt(text)])),
  };
  assert.equal(times('NEXT-1'), 1, 'the follow-up after the wait must run once');
  assert.equal(times('OLD-1') + times('OLD-2'), 0, 'messages queued before the wait must not run');
  assert.equal((await turns()).length - before, 1, 'the follow-up must start exactly one turn');
  for (const text of ['OLD-1', 'OLD-2']) {
    assert.equal(receipt(text).reason, 'not_delivered');
    assert.match(receipt(text).failure, /stopped before this message ran/);
  }
  console.log('PASS: after neo.todo.wait the follow-up runs once and older messages say not delivered');

  await invoke('work.send', { ref, message: 'SLOW-2', todoId });
  await until('SLOW-2 runs', () => times('SLOW-2') === 1);
  await queueEarlier('OLD-3');
  const running = (await turns()).find((turn) => turn.status === 'inProgress');
  assert(running);
  await call('turn/interrupt', { turnId: running.id });
  await until('another client stops the turn', idle);
  await sleep(4000);
  assert.equal(times('OLD-3'), 0, 'an older daemon message restarted a turn another client stopped');
  assert.deepEqual(await held(), ['OLD-3']);
  console.log('PASS: a turn another client stopped is not restarted by an older daemon message');

  await call('thread/queue/add', {
    clientUserMessageId: 'typed-elsewhere',
    input: [{ type: 'text', text: 'HUMAN-1' }],
  });
  const count = (await turns()).length;
  await invoke('work.send', { ref, message: 'NEXT-2', todoId });
  await until('NEXT-2 receipt', () => receipt('NEXT-2') !== null);
  const blocked = receipt('NEXT-2');
  await sleep(2000);
  evidence.blocked = { blocked, held: await held(), newTurns: (await turns()).length - count };
  assert.match(JSON.stringify(blocked), /not_delivered.*typed by the human/);
  assert.deepEqual(await held(), ['OLD-3', 'HUMAN-1']);
  assert.equal((await turns()).length, count);
  console.log('PASS: a held message the daemon did not send blocks the start and stays queued');
} finally {
  await app?.cleanup();
  await other?.close();
  codex.kill('SIGKILL');
  await codexDone;
  model.closeAllConnections();
  model.close();
  writeFileSync(
    join(run, 'evidence/observed.json'),
    JSON.stringify({ ...evidence, asked }, null, 2)
  );
  writeFileSync(join(run, 'evidence/codex.log'), codexLog);
}
