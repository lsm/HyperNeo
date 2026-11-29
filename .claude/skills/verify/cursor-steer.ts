import { strict as assert } from 'node:assert';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { Result, WorkDelivery, WorkDetail, WorkStarted } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const [portText, run] = process.argv.slice(2);
const port = Number(portText);
assert(run && Number.isInteger(port) && port > 0 && port !== 8399);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const journal = join(run, 'evidence/cursor-acp.jsonl');
const workspace = join(run, 'workspace');
mkdirSync(join(run, 'bin'), { recursive: true });
mkdirSync(join(run, 'evidence'), { recursive: true });
mkdirSync(workspace, { recursive: true });
writeFileSync(journal, '');
writeFileSync(
  join(run, 'bin/cursor-agent'),
  `#!/usr/bin/env bun
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
if (process.argv[2] !== 'acp') process.exit(2);
const emit = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
const chunk = (sessionId, text) => emit({ method: 'session/update', params: { sessionId,
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
let running;
let model = 'default';
let effort = 'medium';
const select = (id, category, currentValue, values) => ({ id, category, type: 'select', currentValue,
  options: values.map((value) => ({ value, name: value })) });
const configOptions = () => [
  select('model', 'model', model, ['default', 'claude-opus-5-5']),
  ...(model === 'default' ? [] : [select('effort', 'thought_level', effort, ['low', 'medium', 'high'])]),
];
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  appendFileSync(${JSON.stringify(journal)}, JSON.stringify(frame) + '\\n');
  const { id, method, params } = frame;
  if (method === 'initialize') emit({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (method === 'session/new') emit({ id, result: { sessionId: 'cursor-steer-1', configOptions: configOptions() } });
  else if (method === 'session/set_config_option') {
    if (params.configId === 'model') model = params.value;
    else effort = params.value;
    emit({ id, result: { configOptions: configOptions() } });
  }
  else if (method === 'session/cancel' && running) {
    emit({ id: running, result: { stopReason: 'cancelled' } });
    running = undefined;
  } else if (method === 'session/prompt') {
    if (running) {
      chunk(params.sessionId, '3\\n');
      emit({ id: running, result: { stopReason: 'cancelled' } });
      chunk(params.sessionId, 'PINEAPPLE-42');
      emit({ id, result: { stopReason: 'end_turn' } });
      running = undefined;
    } else {
      chunk(params.sessionId, '1\\n2\\n');
      running = id;
    }
  } else if (id !== undefined) emit({ id, error: { code: -32601, message: 'Method not found' } });
}
`,
  { mode: 0o700 }
);
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
process.chdir(run);
const app = await createDaemonApp({
  config: getConfig({ port, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
let socket: WebSocket | undefined;
try {
  const ws = createLocalSocket(`ws://127.0.0.1:${port}/ws`);
  socket = ws;
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error('Isolated RPC connection failed'));
  });
  const rpc = <T>(name: string, input: object): Promise<T> => {
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${name} timed out`)), 20_000);
      const receive = (event: MessageEvent) => {
        const reply = JSON.parse(String(event.data));
        if (reply.id !== id && reply.requestId !== id) return;
        clearTimeout(timer);
        ws.removeEventListener('message', receive);
        if (reply.error) reject(new Error(JSON.stringify(reply.error)));
        else resolve(reply.data);
      };
      ws.addEventListener('message', receive);
      ws.send(
        JSON.stringify({
          id, type: 'REQ', sessionId: 'global', method: 'operation.invoke',
          data: { name, input }, timestamp: new Date().toISOString(), version: '1.0.0',
        })
      );
    });
  };
  const methods = () =>
    readFileSync(journal, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).method);
  const adapter = 'cursor-cli';
  const results: Record<string, unknown> = {};
  const listed = await rpc<Result<{ id: string; capabilities: string[]; steerBehavior?: string; unsupportedCapabilities?: Record<string, string> }[]>>('work.adapters', {});
  assert(listed.ok);
  const cursor = listed.value.find((entry) => entry.id === adapter);
  assert(cursor?.capabilities.includes('steer') && !cursor.capabilities.includes('queue'), JSON.stringify(cursor));
  assert.equal(cursor.steerBehavior, 'best_effort');
  assert.match(cursor.unsupportedCapabilities?.queue ?? '', /cancels that turn/);
  results.adapter = cursor;

  const started = await rpc<Result<WorkStarted>>('work.start', {
    adapter,
    place: { machine: hostname(), folder: workspace, name: 'Fixture workspace' },
    title: 'Fixture work',
    message: 'Count to 600.',
    model: 'claude-opus-5-5',
    effort: 'high',
  });
  assert(started.ok && started.value.status === 'running', JSON.stringify(started));
  const { ref } = started.value;
  const steer = (target = ref) =>
    rpc<Result<WorkDelivery>>('work.send', { ref: target, message: 'Reply PINEAPPLE-42.', mode: 'steer' });

  const foreign = await steer({ adapter, id: 'foreign' });
  assert(!foreign.ok && foreign.reason === 'not_open', JSON.stringify(foreign));
  const sent = await steer();
  assert(sent.ok && sent.value.receipt, JSON.stringify(sent));
  results.steer = sent;

  let settled = await rpc<Result<WorkDetail>>('work.status', { ref, receipt: sent.value.receipt });
  for (let tries = 0; settled.ok && settled.value.status === 'running' && tries < 200; tries++) {
    await Bun.sleep(25);
    settled = await rpc<Result<WorkDetail>>('work.status', { ref, receipt: sent.value.receipt });
  }
  assert(settled.ok && settled.value.status === 'done', JSON.stringify(settled));
  assert.equal(settled.value.lastReply, 'PINEAPPLE-42');
  const evidence = settled.value.inputEvidence;
  assert(evidence?.state === 'observed', JSON.stringify(evidence));
  assert.deepEqual(evidence.exchange?.map(({ role, text }) => [role, text]), [
    ['user', 'Reply PINEAPPLE-42.'],
    ['agent', 'PINEAPPLE-42'],
  ]);
  results.settled = settled.value;

  const idle = await steer();
  assert(!idle.ok && idle.reason === 'not_open', JSON.stringify(idle));
  assert.deepEqual(methods(), [
    'initialize', 'session/new', 'session/set_config_option', 'session/set_config_option',
    'session/prompt', 'session/prompt',
  ]);
  results.methods = methods();

  writeFileSync(join(run, 'evidence/cursor-steer.json'), JSON.stringify(results, null, 2));
  process.stdout.write(`${JSON.stringify({ passed: 5 })}\n`);
} finally {
  socket?.close();
  await app.cleanup();
}
