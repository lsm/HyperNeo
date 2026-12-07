import { strict as assert } from 'node:assert';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { FindWorkResultSchema } from '../../../packages/daemon/src/lib/drivers/find-operation.ts';
import type { Result } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { workSessionWrites } from '../../../packages/daemon/src/storage/repositories/work-session-repository.ts';
import type { z } from 'zod';

const [portText, mode, executable, run] = process.argv.slice(2);
const port = Number(portText);
assert(run && Number.isInteger(port) && port > 0 && port !== 8399);
assert(mode === 'fixture' || mode === 'signed-out' || mode === 'long-archive');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const cliDir = join(run, 'bin');
mkdirSync(cliDir, { recursive: true });
const cli = join(cliDir, 'cursor-agent');
if (mode === 'signed-out') symlinkSync(executable, cli);
else
  writeFileSync(
    cli,
    `#!/usr/bin/env bun
import { createInterface } from 'node:readline';
if (process.argv[2] !== 'acp') process.exit(2);
let initialized = false;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  let result;
  if (method === 'initialize' && params.protocolVersion === 1) {
    result = { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } };
    initialized = true;
  } else if (initialized && method === 'session/list') {
    const alpha = { sessionId: 'cursor-alpha', cwd: '/synthetic/alpha', title: 'Alpha session', updatedAt: '2026-11-19T15:00:00Z' };
    if (${mode === 'long-archive'}) {
      const archived = Array.from({ length: 11 }, (_, index) => ({
        sessionId: 'cursor-archive-' + index, cwd: '/synthetic/long', title: 'Old session',
      }));
      const open = { sessionId: 'cursor-open-tail', cwd: '/synthetic/long', title: 'Open session' };
      const index = Number(params.cursor ?? 0);
      result = !params.cwd ? { sessions: [...archived, open] }
        : index < archived.length ? { sessions: [archived[index]], nextCursor: String(index + 1) }
        : { sessions: [open] };
    } else if (params.cwd === '/synthetic/repeated') result = { sessions: [], nextCursor: 'repeat' };
    else if (params.cursor === undefined) result = {
      sessions: [alpha].filter(session => !params.cwd || session.cwd === params.cwd), nextCursor: 'next',
    };
    else if (params.cursor === 'next') result = {
      sessions: [{ ...alpha, title: 'Duplicate' }, { sessionId: 'cursor-beta', cwd: '/synthetic/beta' }]
        .filter(session => !params.cwd || session.cwd === params.cwd),
    };
    else process.exit(4);
  } else process.exit(3);
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
}
`,
    { mode: 0o700 }
  );
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
process.chdir(run);
const start = () => createDaemonApp({
  config: getConfig({ port, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
let app = await start();
let socket: WebSocket | undefined;
let calls = 0;
async function connect() {
  const ws = createLocalSocket(`ws://127.0.0.1:${port}/ws`);
  socket = ws;
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error('Isolated RPC connection failed'));
  });
}
try {
  await connect();
  async function rpc<T>(name: string, input: object): Promise<T> {
    const ws = socket!;
    calls++;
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
  }
  const adapter = 'cursor-cli';
  const registered = await rpc<Result<{ id: string; capabilities: string[] }[]>>('work.adapters', {});
  assert(registered.ok);
  assert(registered.value.find((entry) => entry.id === adapter)?.capabilities.includes('find'));
  async function find(query = {}) {
    const result = await rpc<z.infer<typeof FindWorkResultSchema>>('work.find', {
      adapters: [adapter], localOnly: true, ...query,
    });
    const sessions = result.places.flatMap((group) => group.work);
    return { sessions, unreachable: result.unreachable };
  }
  const all = await find();
  if (mode === 'fixture') {
    assert.deepEqual(all.unreachable, []);
    assert.equal(all.sessions.length, 2);
    assert.equal(all.sessions.find((session) => session.ref.id === 'cursor-beta')?.title, 'Untitled Cursor session');
    const alpha = await find({ folder: '/synthetic/alpha', text: 'alpha session' });
    assert.deepEqual(alpha.sessions.map(({ ref }) => [ref.adapter, ref.id]), [[adapter, 'cursor-alpha']]);
    assert.equal(alpha.sessions[0].lastActivityAt, Date.parse('2026-11-19T15:00:00Z'));
    const beta = await find({ text: 'untitled Cursor session', limit: 1 });
    assert.deepEqual(beta.sessions.map(({ ref }) => ref.id), ['cursor-beta']);
    const exact = await find({ id: 'cursor-beta', limit: 1 });
    assert.deepEqual(exact.sessions.map(({ ref }) => ref.id), ['cursor-beta']);
    const loop = await find({ folder: '/synthetic/repeated' });
    assert.equal(loop.sessions.length, 0);
    assert.deepEqual(loop.unreachable, [
      { source: adapter, reason: 'Cursor CLI repeated an ACP session cursor.' },
    ]);
    assert.equal((await find({ text: 'missing' })).sessions.length, 0);
    const ref = { adapter, id: 'cursor-alpha' };
    const recorded = { title: 'Recorded Cursor worker', status: 'failed', lastActivityAt: 1_790_000_000_000 };
    await app.db.gateway.call(workSessionWrites, 'saveSessions', [
      { ...ref, name: recorded.title, status: recorded.status, lastActivityAt: recorded.lastActivityAt },
    ], recorded.lastActivityAt);
    type State = typeof recorded & { ref: typeof ref; archived: boolean };
    const activity = (cursor?: string) =>
      rpc<{ events: State[]; cursor: string }>('work.activity.read', cursor ? { cursor } : {});
    const initial = await activity();
    const checkState = (event: State | undefined, archived: boolean) => {
      assert(event, 'Expected a Cursor session state change in the activity feed');
      const { title, status, lastActivityAt } = event;
      assert.deepEqual({ title, status, lastActivityAt, archived: event.archived }, { ...recorded, archived });
    };
    const archive = () => rpc<Result<{ archived: boolean }>>('neo.session.archive', { ref });
    assert.deepEqual(await archive(), { ok: true, value: { archived: true } });
    const archivedActivity = await activity(initial.cursor);
    checkState(archivedActivity.events.find((event) => event.ref.id === ref.id), true);
    assert.deepEqual(await archive(), { ok: true, value: { archived: false } });
    assert.deepEqual((await find({ limit: 1 })).sessions.map(({ ref }) => ref.id), ['cursor-beta']);
    assert.equal((await find({ text: 'alpha session' })).sessions.length, 0);
    assert.equal((await find({ id: ref.id })).sessions[0]?.archived, true);
    assert.equal((await find({ text: 'alpha session', includeClosed: true })).sessions[0]?.archived, true);
    socket?.close();
    await app.cleanup();
    app = await start();
    await connect();
    assert.equal((await find({ text: 'alpha session' })).sessions.length, 0);
    assert.equal((await find({ id: ref.id })).sessions[0]?.archived, true);
    assert.deepEqual(await rpc('neo.session.unarchive', { ref }), { ok: true, value: { unarchived: true } });
    const restoredActivity = await activity(archivedActivity.cursor);
    checkState(restoredActivity.events.find((event) => event.ref.id === ref.id), false);
    assert.deepEqual(await rpc('neo.session.unarchive', { ref }), { ok: true, value: { unarchived: false } });
    assert.equal((await find({ id: ref.id })).sessions[0]?.archived, undefined);
  } else if (mode === 'long-archive') {
    for (let index = 0; index < 11; index++) {
      const ref = { adapter, id: `cursor-archive-${index}` };
      assert.deepEqual(await rpc('neo.session.archive', { ref }), { ok: true, value: { archived: true } });
    }
    const result = await find({ folder: '/synthetic/long', limit: 1 });
    assert.deepEqual(result.unreachable, []);
    assert.deepEqual(result.sessions.map(({ ref }) => ref.id), ['cursor-open-tail']);
    console.log('PASS: found one open session after eleven archived-only pages.');
  } else {
    assert.equal(all.sessions.length, 0);
    assert.deepEqual(all.unreachable, [
      { source: adapter, reason: 'Cursor CLI authentication required. Run cursor-agent login.' },
    ]);
  }
  process.stdout.write(JSON.stringify({
    mode,
    calls,
    sessions: all.sessions.length,
    unreachable: all.unreachable.length,
  }) + '\n');
} finally {
  socket?.close();
  await app.cleanup();
}
