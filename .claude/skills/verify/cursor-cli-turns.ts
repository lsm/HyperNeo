import { observeSlowFile } from './slow-file.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
writeFileSync(join(bin, 'cursor-agent'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const id = '7c3e9a10-4b2d-4f6e-9a8b-0c1d2e3f4a5b';
const running = '2a6d0f1e-7b8c-4d9e-8f0a-1b2c3d4e5f60';
const base = Date.parse('2026-11-29T07:20:00Z');

const varint = (value: number) => {
  const bytes: number[] = [];
  for (; value >= 0x80; value = Math.floor(value / 128)) bytes.push((value % 128) | 0x80);
  return [...bytes, value];
};
const field = (number: number, value: number | string | Uint8Array) => {
  if (typeof value === 'number') return [...varint(number * 8), ...varint(value)];
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  return [...varint(number * 8 + 2), ...varint(bytes.length), ...bytes];
};
const message = (...fields: number[][]) => new Uint8Array(fields.flat());

function writeStore(session: string, pending: boolean) {
  const blobs = new Map<string, Uint8Array>();
  const put = (data: Uint8Array | string) => {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    const ref = createHash('sha256').update(bytes).digest();
    blobs.set(ref.toString('hex'), bytes);
    return new Uint8Array(ref);
  };
  const user = (messageId: string, text: string, at: number) =>
    put(message(field(1, text), field(2, messageId), field(25, base + at), field(26, base + at)));
  const thinking = (start: number, end: number) =>
    put(message(field(3, message(field(1, 'Thinking.'), field(3, base + start), field(4, base + end)))));
  const reply = (text: string, at: number) => put(message(field(1, message(field(1, text), field(2, base + at)))));
  const tool = (start: number, end: number) =>
    put(message(field(2, message(field(57, 'call-1'), field(59, base + start), field(60, base + end)))));
  const turn = (input: Uint8Array, ...steps: Uint8Array[]) =>
    put(message(field(1, message(field(1, input), ...steps.map((step) => field(2, step))))));
  const chat = (role: string) => put(JSON.stringify({ role, content: [{ type: 'text', text: 'x' }] }));
  const root = put(
    message(
      field(1, chat('system')),
      field(1, chat('user')),
      field(1, chat('assistant')),
      field(8, turn(user('input-1', 'Name a lighthouse.', 0), thinking(1, 2), reply('Fastnet, https://example.test/fastnet', 3))),
      field(8, turn(user('input-2', 'Check the map.', 10), reply('Looking.', 11), tool(12, 14), reply('Done.', 15))),
      ...(pending ? [field(4, JSON.stringify({ role: 'assistant', content: [] }))] : [])
    )
  );
  const folder = join(home, '.cursor/acp-sessions', session);
  mkdirSync(folder, { recursive: true });
  const db = new Database(join(folder, 'store.db'));
  db.exec('CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)');
  const insert = db.prepare('INSERT INTO blobs VALUES (?, ?)');
  for (const [key, data] of blobs) insert.run(key, data);
  const meta = { agentId: session, latestRootBlobId: Buffer.from(root).toString('hex'), createdAt: base };
  db.prepare('INSERT INTO meta VALUES (?, ?)').run('0', Buffer.from(JSON.stringify(meta)).toString('hex'));
  db.close();
}
writeStore(id, false);
writeStore(running, true);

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
  const capabilities = adapters.value.find((entry) => entry.id === 'cursor-cli')?.capabilities;
  assert(capabilities?.includes('turns'), JSON.stringify(capabilities));
  const ref = { adapter: 'cursor-cli', id };
  const readFirst = () => turns({ ref });
  const first = process.argv[2] === 'slow-store'
    ? await observeSlowFile(run, join(home, '.cursor/acp-sessions', id, 'store.db'), 'access', readFirst)
    : await readFirst();
  assert(first.ok, JSON.stringify(first));
  const facts = first.value.turns.map(({ id, ended, startedAt, endedAt, inputs, finalUrls }) => ({ id, ended, startedAt, endedAt, inputs, finalUrls }));
  assert.deepEqual(facts, [
    { id: 'input-1', ended: 'done', startedAt: base, endedAt: base + 3, inputs: ['input-1'], finalUrls: ['https://example.test/fastnet'] },
    { id: 'input-2', ended: 'done', startedAt: base + 10, endedAt: base + 15, inputs: ['input-2'], finalUrls: [] },
  ]);
  const later = await turns({ ref, cursor: first.value.turns[0].cursor });
  assert(later.ok && later.value.turns.map((turn) => turn.id).join() === 'input-2', JSON.stringify(later));
  const limited = await turns({ ref, limit: 1 });
  assert(limited.ok && limited.value.turns.map((turn) => turn.id).join() === 'input-1', JSON.stringify(limited));
  const pending = await turns({ ref: { ...ref, id: running } });
  assert(pending.ok && pending.value.turns.map((turn) => turn.id).join() === 'input-1', JSON.stringify(pending));
  const missing = await turns({ ref: { ...ref, id: '11111111-2222-4333-8444-555555555555' } });
  assert(!missing.ok && missing.reason === 'not_found', JSON.stringify(missing));
  const traversal = await turns({ ref: { ...ref, id: '../acp-sessions/x' } });
  assert(!traversal.ok && traversal.reason === 'not_found', JSON.stringify(traversal));
  const proof = {
    passed: true,
    capabilities,
    turns: facts,
    laterTurns: later.value.turns.map((turn) => turn.id),
    limited: limited.value.turns.map((turn) => turn.id),
    whileWriting: pending.value.turns.map((turn) => turn.id),
    missing: missing.ok ? null : missing.reason,
    traversal: traversal.ok ? null : traversal.reason,
  };
  mkdirSync(join(run, 'evidence'), { recursive: true });
  writeFileSync(join(run, 'evidence', 'cursor-cli-turns.json'), JSON.stringify(proof, null, 2));
  console.log(JSON.stringify(proof));
} finally {
  await socket.close();
  await closed;
  hub.cleanup();
  await app.cleanup();
}
