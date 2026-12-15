import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import type { Result, WorkDelivery, WorkDetail, WorkStarted } from '../../../packages/daemon/src/lib/drivers/types.ts';

const repo = resolve(import.meta.dir, '../../..');
const run = resolve(process.argv.at(-1)!);
const engine = process.env.VERIFY_CLAUDE!;
assert(engine?.startsWith('/'), 'VERIFY_CLAUDE must be the installed claude executable');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));

const DEFAULT = 'claude-sonnet-5-5';
const ASKED = { model: 'claude-opus-5-5', effort: 'high' };
const SWITCHED = { model: 'claude-haiku-5-5', effort: 'low' };
const home = join(run, 'home');
const scope = join(home, 'Library/Application Support/Claude/claude-code-sessions/synthetic/account');
const evidence = join(run, 'evidence');
const workspace = join(run, 'workspace');
for (const dir of [evidence, workspace, scope, join(home, '.claude'), join(run, 'bin')]) mkdirSync(dir, { recursive: true });
writeFileSync(join(home, '.claude/settings.json'), JSON.stringify({ model: DEFAULT, apiKeyHelper: 'printf synthetic-loopback-only' }));

const requests: { model?: string; effort?: string; text: string }[] = [];
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    if (request.url.includes('count_tokens')) return Response.json({ input_tokens: 100 });
    const body = (await request.json()) as { model?: string; output_config?: { effort?: string }; messages?: unknown };
    requests.push({ model: body.model, effort: body.output_config?.effort, text: JSON.stringify(body.messages) });
    const usage = { input_tokens: 10, output_tokens: 10 };
    const events = [
      ['message_start', { type: 'message_start', message: { id: `msg_${requests.length}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ready' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage }],
      ['message_stop', { type: 'message_stop' }],
    ];
    return new Response(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  },
});
assert.notEqual(server.port, 8399);

const shim = (name: string, body: string) => writeFileSync(join(run, 'bin', name), body, { mode: 0o700 });
shim('claude', `#!/bin/sh
[ "$1" = agents ] && { echo '[]'; exit 0; }
export ANTHROPIC_BASE_URL=http://127.0.0.1:${server.port} CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
exec ${JSON.stringify(engine)} "$@"
`);
shim('script', `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const id = process.argv.at(-1);
const cwd = process.cwd();
const transcript = join(${JSON.stringify(home)}, '.claude/projects', cwd.replace(/[/.]/g, '-'), id + '.jsonl');
const model = readFileSync(transcript, 'utf8').trim().split('\\n').map(line => JSON.parse(line)).find(row => row.type === 'assistant').message.model;
writeFileSync(join(${JSON.stringify(scope)}, 'local_' + id + '.json'), JSON.stringify({ sessionId: 'local_' + id, cliSessionId: id, cwd, originCwd: cwd, title: 'TEST model worker', lastActivityAt: Date.now(), isArchived: false, permissionMode: 'default', model, fromCliTranscript: true }));
`);
for (const name of ['gh', 'open', 'ps']) shim(name, '#!/bin/sh\nexit 1\n');

const { createDaemonApp } = await import(join(repo, 'packages/daemon/src/app.ts'));
const { getConfig } = await import(join(repo, 'packages/daemon/src/config.ts'));
const { createLocalSocket } = await import(join(repo, 'packages/daemon/src/lib/pairing/local-credential.ts'));
const app = await createDaemonApp({ config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false });
const observed: Record<string, unknown> = { loginDefault: DEFAULT, asked: ASKED, switchedInApp: SWITCHED };
let ws: WebSocket | undefined;
try {
  assert.notEqual(app.server.port, 8399);
  const socket = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`) as WebSocket;
  ws = socket;
  await new Promise<void>((done, fail) => { socket.onopen = () => done(); socket.onerror = () => fail(new Error('connection failed')); });
  const rpc = <T>(name: string, input: unknown) => new Promise<T>((done, fail) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => fail(new Error(`${name} timed out`)), 150_000);
    const receive = (event: MessageEvent) => {
      const reply = JSON.parse(String(event.data));
      if (reply.id !== id && reply.requestId !== id) return;
      clearTimeout(timer);
      socket.removeEventListener('message', receive);
      if (reply.error) fail(new Error(JSON.stringify(reply.error)));
      else done(reply.data);
    };
    socket.addEventListener('message', receive);
    socket.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method: 'operation.invoke', data: { name, input }, timestamp: new Date().toISOString(), version: '1.0.0' }));
  });
  const caller = 'synthetic-model-origin';
  const now = new Date().toISOString();
  await app.db.createSession({ id: caller, title: caller, workspacePath: workspace, createdAt: now, lastActiveAt: now, status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  const from = `session:${caller}`;
  const turn = async (marker: string) => {
    for (let poll = 0; poll < 100 && !requests.some(row => row.text.includes(marker)); poll++) await Bun.sleep(100);
    const sent = requests.find(row => row.text.includes(marker));
    assert(sent, `${marker} never reached the model`);
    return { model: sent.model, effort: sent.effort };
  };
  const started = await rpc<Result<WorkStarted>>('work.start', { adapter: 'claude-desktop', from, place: { machine: hostname(), folder: workspace, name: 'Synthetic project' }, title: 'TEST model worker', ...ASKED, message: 'FIRST_TASK_MARKER' });
  assert(started.ok, JSON.stringify(started));
  const ref = started.value.ref;
  const transcript = join(home, '.claude/projects', workspace.replace(/[/.]/g, '-'), ref.id.slice('local_'.length) + '.jsonl');
  const { readClaudeTurnFacts } = await import(join(repo, 'packages/daemon/src/lib/drivers/claude-turn-facts.ts'));
  const { readDriverOutcome } = await import(join(repo, 'packages/daemon/src/lib/neo/driver-work.ts'));
  const { deliveryKeys } = await import(join(repo, 'packages/daemon/src/storage/repositories/work-turn-todo-worker.ts'));
  const status = async (model: string) => {
    for (let poll = 0; ; poll++) {
      const read = await rpc<Result<WorkDetail>>('work.status', { ref });
      assert(read.ok, JSON.stringify(read));
      if (read.value.model === model || poll === 50) return { model: read.value.model, effort: read.value.effort };
      await Bun.sleep(200);
    }
  };
  const send = async (marker: string) => {
    const sent = await rpc<Result<WorkDelivery>>('work.send', { ref, from, message: marker });
    assert(sent.ok && sent.value.delivered, JSON.stringify(sent));
    return turn(marker);
  };
  observed.preparation = { model: requests[0].model, effort: requests[0].effort };
  observed.firstTask = await turn('FIRST_TASK_MARKER');
  observed.followUp = await send('FOLLOW_UP_MARKER');
  observed.followUpStatus = await status(ASKED.model);
  const recordPath = join(scope, `${ref.id}.json`);
  writeFileSync(recordPath, JSON.stringify({ ...JSON.parse(readFileSync(recordPath, 'utf8')), ...SWITCHED }));
  observed.afterSwitch = await send('SWITCHED_IN_APP_MARKER');
  observed.afterSwitchStatus = await status(SWITCHED.model);
  const [preparation, task] = await readClaudeTurnFacts(transcript, undefined, 2);
  assert(preparation?.id && task, 'Expected the preparation and first task turns');
  assert.equal(started.value.startedTurnId, preparation.id);
  const taskInput = started.value.receipt?.inputId;
  assert(taskInput && task.inputs.includes(taskInput), 'The Desktop wake receipt must identify the first task input');
  assert.notEqual(taskInput, preparation.id);
  const outcome = readDriverOutcome({ verb: 'start' }, { kind: 'completed', value: started });
  const keys = deliveryKeys({ outcome });
  assert.deepEqual(keys, [taskInput, preparation.id]);
  observed.start = { deliveryKeys: keys.length, preparationMatched: true, taskInputMatched: true };
  console.log('PASS work.start matched two delivery keys to the preparation and first task turns');
  for (const key of ['preparation', 'firstTask', 'followUp', 'followUpStatus']) assert.deepEqual(observed[key], ASKED, key);
  for (const key of ['afterSwitch', 'afterSwitchStatus']) assert.equal((observed[key] as { model?: string }).model, SWITCHED.model, key);
  console.log('PASS: installed claude kept the requested model and effort through the first task and a follow-up, then followed an in-app switch.');
} finally {
  ws?.close();
  await app.cleanup();
  server.stop(true);
  writeFileSync(join(evidence, 'observed.json'), JSON.stringify({ ...observed, requests: requests.map(({ model, effort }) => ({ model, effort })) }, null, 2));
}
