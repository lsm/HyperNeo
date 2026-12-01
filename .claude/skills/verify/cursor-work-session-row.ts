import { strict as assert } from 'node:assert';
import { mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { Result, WorkStarted } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const [portText, run] = process.argv.slice(2);
const port = Number(portText);
assert(run && Number.isInteger(port) && port > 0 && port !== 8399);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const dbPath = join(run, 'data/daemon.db');
const release = join(run, 'release');
const workspace = join(run, 'workspace');
mkdirSync(join(run, 'bin'), { recursive: true });
mkdirSync(join(run, 'evidence'), { recursive: true });
mkdirSync(workspace, { recursive: true });
writeFileSync(
  join(run, 'bin/cursor-agent'),
  `#!/usr/bin/env bun
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
if (process.argv[2] !== 'acp') process.exit(2);
const emit = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
let model = 'default';
let effort = 'medium';
const select = (id, category, currentValue, values) => ({ id, category, type: 'select', currentValue,
  options: values.map((value) => ({ value, name: value })) });
const configOptions = () => [
  select('model', 'model', model, ['default', 'claude-opus-5-5']),
  ...(model === 'default' ? [] : [select('effort', 'thought_level', effort, ['low', 'medium', 'high'])]),
];
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') emit({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (method === 'session/new') emit({ id, result: { sessionId: 'cursor-row-1', configOptions: configOptions() } });
  else if (method === 'session/set_config_option') {
    if (params.configId === 'model') model = params.value;
    else effort = params.value;
    emit({ id, result: { configOptions: configOptions() } });
  }
  else if (method === 'session/prompt') {
    while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(25);
    emit({ method: 'session/update', params: { sessionId: params.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DONE' } } } });
    emit({ id, result: { stopReason: 'end_turn' } });
  } else if (id !== undefined) emit({ id, error: { code: -32601, message: 'Method not found' } });
}
`,
  { mode: 0o700 }
);
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
process.chdir(run);

type Row = { adapter: string; id: string; name: string; status: string; seq: number };
const rows = (): Row[] => {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db
      .prepare(
        `SELECT adapter, id, name, status, change_seq AS seq FROM work_sessions
         WHERE adapter = 'cursor-cli' ORDER BY id`
      )
      .all() as Row[];
  } finally {
    db.close();
  }
};
const until = async (check: () => boolean, what: string) => {
  for (let tries = 0; tries < 400; tries++) {
    if (check()) return;
    await Bun.sleep(25);
  }
  assert.fail(`${what}: ${JSON.stringify(rows())}`);
};
const boot = () =>
  createDaemonApp({
    config: getConfig({ port, host: '127.0.0.1', dbPath }),
    verbose: false,
  });

const results: Record<string, unknown> = {};
await (await boot()).cleanup();
const seed = new Database(dbPath);
seed
  .prepare(
    `INSERT INTO work_sessions (adapter, id, name, status, archived, last_activity_at, updated_at, change_seq)
     VALUES ('cursor-cli', 'orphan-1', 'Left running', 'running', 0, 1, 1, 1)`
  )
  .run();
seed.close();
results.seeded = rows();

const app = await boot();
let socket: WebSocket | undefined;
try {
  await until(
    () => rows().find((row) => row.id === 'orphan-1')?.status === 'stopped',
    'orphaned running row was not stopped at startup'
  );
  const orphan = rows().find((row) => row.id === 'orphan-1')!;
  assert(orphan.seq > 1, JSON.stringify(orphan));
  results.afterRestart = rows();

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

  const started = await rpc<Result<WorkStarted>>('work.start', {
    adapter: 'cursor-cli',
    place: { machine: hostname(), folder: workspace, name: 'Fixture workspace' },
    title: 'Row fixture',
    message: 'Reply DONE.',
    model: 'claude-opus-5-5',
    effort: 'high',
  });
  assert(started.ok && started.value.status === 'running', JSON.stringify(started));
  const turn = () => rows().find((row) => row.id === 'cursor-row-1');
  await until(() => turn()?.status === 'running', 'turn start did not write a running row');
  const running = turn()!;
  assert.equal(running.name, 'Row fixture');
  assert(running.seq > orphan.seq, JSON.stringify(running));
  results.running = running;

  writeFileSync(release, '');
  await until(() => turn()?.status === 'done', 'turn end did not write a done row');
  const done = turn()!;
  assert(done.seq > running.seq, JSON.stringify(done));
  results.done = done;

  writeFileSync(join(run, 'evidence/cursor-work-session-row.json'), JSON.stringify(results, null, 2));
  process.stdout.write(`${JSON.stringify({ passed: 3, orphan, running, done })}\n`);
} finally {
  socket?.close();
  await app.cleanup();
}
