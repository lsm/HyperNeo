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
const until = async (
  what: string,
  ready: () => boolean | Promise<boolean>,
  limit = 100_000
) => {
  const deadline = performance.now() + limit;
  while (!(await ready())) {
    assert(performance.now() < deadline, `timed out: ${what}`);
    await sleep(50);
  }
};

const marker = (text: string) => /(?:FIRST|BATCH)-\d/.exec(text)?.[0] ?? text.slice(0, 80);
const asked: { text: string; at: number }[] = [];
const model = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => (body += chunk));
  request.on('end', () => {
    const input = (JSON.parse(body || '{}').input ?? []) as {
      role?: string;
      content?: { text?: string }[];
    }[];
    const text = input.filter((item) => item.role === 'user').at(-1)?.content?.at(-1)?.text ?? '';
    asked.push({ text: marker(text), at: Date.now() });
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.flushHeaders();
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
    setTimeout(() => {
      events.forEach(([type, data], index) =>
        response.write(
          `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: index, ...data })}\n\n`
        )
      );
      response.end();
    }, 3000);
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
  const handler = createOperationMcpHandler(
    () => app!.sessionManager.getOperationRegistry(),
    () => ({ sessionId, role: 'neo' })
  );
  new NeoAskTodoRepository(db).openMatter({
    id: 'synthetic-ask',
    projectId: null,
    sessionId,
    originMessageId: 'neo-track:synthetic-ask',
    title: 'Synthetic follow-ups',
    sourcePlan: null, goal: false,
    request: 'Send several follow-ups to one Codex worker',
    createdAt: 1,
  });
  const invoke = async (name: string, input: unknown) => {
    const reply = await handler({ name, input: withTodoOperationWork(name, input) });
    const result = JSON.parse((reply.content[0] as { text: string }).text);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result;
  };
  const added = await invoke('neo.todo.add', {
    plan: false,
    after: [],
    askId: 'synthetic-ask',
    title: 'Busy worker',
    doneWhen: 'Follow-ups run once each',
    check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'missing-proof') } },
    instruction: 'FIRST-1',
    target: { verb: 'send', ref, provider: 'openai', model: 'gpt-5.5', effort: 'medium' },
  });
  await until('the instruction reaches the model', () =>
    asked.some((entry) => entry.text === 'FIRST-1')
  );
  const batch = ['BATCH-1', 'BATCH-2', 'BATCH-3', 'BATCH-4'];
  const sentAt = Date.now();
  for (const message of batch) await invoke('work.send', { ref, message, todoId: added.todo.id });
  const reached = () => batch.map((text) => asked.find((entry) => entry.text === text));
  await until('the whole batch reaches the model', () => reached().every(Boolean), 300_000);
  const seconds = reached().map((entry) => Math.round((entry!.at - sentAt) / 100) / 10);
  evidence.secondsAfterSend = seconds;
  console.log(`seconds after send: ${seconds.join(', ')}`);
  assert.deepEqual(
    asked.map((entry) => entry.text),
    ['FIRST-0', 'FIRST-1', ...batch]
  );
  assert(seconds.at(-1)! < 45, 'the queued batch must drain without a minute between messages');
  console.log('PASS: four queued follow-ups drain in order, seconds apart');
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
