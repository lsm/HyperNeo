import { observeSlowFile } from './slow-file.ts';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { Result } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = process.argv.at(-1)!;
const home = join(run, 'home');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, home);
const bin = join(home, '.local/bin');
mkdirSync(bin, { recursive: true });
writeFileSync(join(bin, 'agy'), '#!/bin/sh\necho 1.5.17\nexit 1\n', { mode: 0o700 });
const conversations = join(home, '.gemini/antigravity-cli/conversations');
mkdirSync(conversations, { recursive: true });
const id = '0b6f1d2e-3c4a-4b5d-8e6f-7a8b9c0d1e2f';

const varint = (value: number) => {
  const bytes: number[] = [];
  for (; value >= 0x80; value = Math.floor(value / 128)) bytes.push((value % 128) | 0x80);
  return [...bytes, value];
};
const field = (number: number, value: number | string | Uint8Array) =>
  typeof value === 'number'
    ? [...varint(number * 8), ...varint(value)]
    : (() => {
        const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
        return [...varint(number * 8 + 2), ...varint(bytes.length), ...bytes];
      })();
const message = (...fields: number[][]) => new Uint8Array(fields.flat());
const base = Date.parse('2026-11-28T10:00:00Z') / 1000;
const at = (second: number) => message(field(1, base + second), field(2, 250_000_000));
const metadata = (created: number, completed?: number) =>
  message(field(1, at(created)), ...(completed === undefined ? [] : [field(8, at(completed))]));
const user = (text: string, clientMessageId?: string) =>
  message(field(19, message(field(2, text), ...(clientMessageId ? [field(19, clientMessageId)] : []))));
const reply = (text: string) => message(field(20, message(field(1, text))));
const steps: [type: number, status: number, metadata: Uint8Array, payload: Uint8Array][] = [
  [101, 3, metadata(0), message()],
  [14, 3, metadata(1), user('Name a lighthouse.', 'input-1')],
  [15, 3, metadata(2, 3), reply('Fastnet, https://example.test/fastnet')],
  [14, 3, metadata(4), user('Another one.')],
  [17, 3, metadata(5), message()],
  [15, 6, metadata(6, 7), reply('Hook')],
  [14, 3, metadata(8), user('A third.')],
  [15, 2, metadata(9), reply('Still writing')],
];
const store = new Database(join(conversations, `${id}.db`));
store.exec(`CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0,
  status integer NOT NULL DEFAULT 0, metadata blob, step_payload blob)`);
const insert = store.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)');
steps.forEach(([type, status, meta, payload], index) => insert.run(index, type, status, meta, payload));
store.close();

const app = await createDaemonApp({
  config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true, disableGoalProcessing: true },
  verbose: false,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
let closed = Promise.resolve();
const socket = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket(url) {
    const connection = createLocalSocket(url);
    closed = new Promise<void>((resolve) => connection.addEventListener('close', () => resolve(), { once: true }));
    return connection;
  },
});
hub.registerTransport(socket);
type Turn = { id: string; ended: string; startedAt: number; endedAt: number; inputs: string[]; finalUrls: string[]; cursor: string };
const invoke = <T>(name: string, input: object) => hub.request<T>('operation.invoke', { name, input });
const turns = (input: object) => invoke<Result<{ turns: Turn[] }>>('work.turns', input);
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  await socket.connect();
  const adapters = await invoke<Result<{ id: string; capabilities: string[] }[]>>('work.adapters', {});
  assert(adapters.ok, JSON.stringify(adapters));
  const capabilities = adapters.value.find((entry) => entry.id === 'antigravity-cli')?.capabilities;
  assert(capabilities?.includes('turns'), JSON.stringify(capabilities));
  const ref = { adapter: 'antigravity-cli', id };
  const readFirst = () => turns({ ref });
  const first = process.argv[2] === 'slow-store'
    ? await observeSlowFile(run, join(conversations, `${id}.db`), 'access', readFirst)
    : await readFirst();
  assert(first.ok, JSON.stringify(first));
  const facts = first.value.turns.map(({ id, ended, startedAt, endedAt, inputs, finalUrls }) => ({ id, ended, startedAt, endedAt, inputs, finalUrls }));
  assert.deepEqual(facts, [
    { id: 'step-1', ended: 'done', startedAt: (base + 1) * 1000 + 250, endedAt: (base + 3) * 1000 + 250, inputs: ['input-1'], finalUrls: ['https://example.test/fastnet'] },
    { id: 'step-3', ended: 'stopped', startedAt: (base + 4) * 1000 + 250, endedAt: (base + 7) * 1000 + 250, inputs: ['step-3'], finalUrls: [] },
  ]);
  const later = await turns({ ref, cursor: first.value.turns[0].cursor });
  assert(later.ok && later.value.turns.map((turn) => turn.id).join() === 'step-3', JSON.stringify(later));
  const limited = await turns({ ref, limit: 1 });
  assert(limited.ok && limited.value.turns.map((turn) => turn.id).join() === 'step-1', JSON.stringify(limited));
  const missing = await turns({ ref: { ...ref, id: '11111111-2222-4333-8444-555555555555' } });
  assert(!missing.ok && missing.reason === 'not_found', JSON.stringify(missing));
  const traversal = await turns({ ref: { ...ref, id: '../conversations/x' } });
  assert(!traversal.ok && traversal.reason === 'not_found', JSON.stringify(traversal));
  const proof = {
    passed: true,
    capabilities,
    turns: facts,
    laterTurns: later.value.turns.map((turn) => turn.id),
    limited: limited.value.turns.map((turn) => turn.id),
    missing: missing.ok ? null : missing.reason,
    traversal: traversal.ok ? null : traversal.reason,
  };
  mkdirSync(join(run, 'evidence'), { recursive: true });
  writeFileSync(join(run, 'evidence', 'antigravity-cli-turns.json'), JSON.stringify(proof, null, 2));
  console.log(JSON.stringify(proof));
} finally {
  await socket.close();
  await closed;
  hub.cleanup();
  await app.cleanup();
}
