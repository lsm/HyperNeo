import { observeSlowFile } from './slow-file.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { strict as assert } from 'node:assert';
import { appendFileSync, existsSync, renameSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { Result, WorkStarted } from '../../../packages/daemon/src/lib/drivers/types.ts';

const [portText, ...args] = process.argv.slice(2);
const runText = args.pop();
const [mode = 'all'] = args;
assert(runText);
const run = resolve(runText);
const port = Number(portText);
assert(Number.isInteger(port) && port > 0 && port < 65536 && port !== 8399);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
for (const dir of ['bin', 'evidence', 'workspace']) mkdirSync(join(run, dir), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const fixture = fileURLToPath(new URL('../../../packages/daemon/tests/fixtures/copilot-sdk.ts', import.meta.url));
const fixtureFlags = ['--production-version', '--durable-inputs'];
if (mode === 'protocol-four') fixtureFlags.push('--protocol-four');
writeFileSync(join(run, 'bin/copilot'), `#!/usr/bin/env bun\nprocess.argv.push(...${JSON.stringify(fixtureFlags)}); await import(${JSON.stringify(fixture)});\n`, { mode: 0o700 });
writeFileSync(join(run, 'bin/opencode'), '#!/bin/sh\nexit 19\n', { mode: 0o700 });
process.env.COPILOT_CLI_PATH = join(run, 'bin/copilot');
const network = globalThis.fetch;
globalThis.fetch = (() => { throw new Error('External HTTP disabled'); }) as typeof fetch;
mkdirSync(join(run, 'home/evidence'), { recursive: true });
writeFileSync(join(run, 'home/copilot-list.json'), '[]');
const observations: unknown[] = [];
if (mode === 'runtime-wait') {
  const { mock } = await import('bun:test');
  const runtime = await import('../../../packages/daemon/src/lib/providers/anthropic-copilot/copilot-cli-resolver.ts');
  const { waitForDownload } = await import('../../../packages/daemon/src/lib/agent/npm-package-download.ts');
  const pending = new Promise<never>(() => {});
  mock.module('../../../packages/daemon/src/lib/providers/anthropic-copilot/copilot-cli-resolver.ts', () => ({ ...runtime, resolveCopilotRuntime: (_env: unknown, waitMs?: number) => waitMs === undefined ? pending : waitForDownload(pending, waitMs / 1000, 'Copilot runtime') }));
}
process.chdir(run);
const config = getConfig({ port, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') });
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let ws: WebSocket | undefined;
async function connect() {
  app = await createDaemonApp({ config, verbose: false });
  ws = createLocalSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise<void>((done, fail) => { ws!.onopen = () => done(); ws!.onerror = () => fail(new Error('connection failed')); });
}
function rpc(name: string, input: unknown): Promise<unknown> {
  return new Promise((done, fail) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => { ws!.removeEventListener('message', receive); fail(new Error(`${name} timeout`)); }, mode === 'runtime-wait' ? 1000 : 20000);
    const receive = (event: MessageEvent) => {
      const reply = JSON.parse(String(event.data));
      if (reply.id !== id && reply.requestId !== id) return;
      ws!.removeEventListener('message', receive);
      clearTimeout(timer); observations.push({ name, input, reply });
      if (reply.error) fail(new Error(JSON.stringify(reply.error))); else done(reply.data);
    };
    ws!.addEventListener('message', receive);
    ws!.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method: 'operation.invoke', data: { name, input }, timestamp: new Date().toISOString(), version: '1.0.0' }));
  });
}
const start = async (message: string, folder = join(run, 'workspace')) => {
  const reply = await rpc('work.start', { adapter: 'copilot-cli', place: { machine: hostname(), folder, name: 'Synthetic project' }, title: 'Synthetic Copilot work', model: 'synthetic-effort-model', effort: 'medium', message }) as Result<WorkStarted>;
  assert(reply.ok, JSON.stringify(reply)); return reply.value;
};
const calls = () => readFileSync(join(run, 'workspace/calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
async function restart() { ws?.close(); await app!.cleanup(); app = undefined; await connect(); }
try {
  await connect();
  const adapters = await rpc('work.adapters', {}) as Result<{ id: string; capabilities: string[] }[]>;
  assert(adapters.ok, JSON.stringify(adapters));
  assert(!adapters.value.some(adapter => adapter.id === 'opencode'));
  const copilot = adapters.value.find(adapter => adapter.id === 'copilot-cli');
  for (const capability of ['find', 'start', 'send', 'queue', 'status', 'stop']) assert(copilot?.capabilities.includes(capability));
  if (mode === 'runtime-wait') {
    const found = await rpc('work.find', { adapters: ['copilot-cli'], localOnly: true }) as { places: unknown[]; unreachable: { reason: string }[] };
    assert.deepEqual(found.places, []);
    assert(found.unreachable.some(source => source.reason.includes('Copilot runtime is still downloading')), JSON.stringify(found));
    observations.push({ boundedRuntimeWait: true, found });
  } else if (mode === 'slow-cli') {
    const { mock } = await import('bun:test');
    const fs = await import('node:fs');
    const { existsSync: exists } = fs;
    let probes = 0;
    mock.module('node:fs', () => ({ ...fs, existsSync(path: string) {
      if (path === process.env.COPILOT_CLI_PATH) { probes++; Bun.sleepSync(800); }
      return exists(path);
    } }));
    writeFileSync(join(run, 'home/copilot-list.json'), JSON.stringify([
      { sessionId: 'external', cwd: '/synthetic/project', title: 'External', updatedAt: new Date().toISOString() },
    ]));
    let last = performance.now();
    let gap = 0;
    const tick = () => {
      const now = performance.now();
      gap = Math.max(gap, now - last);
      last = now;
    };
    const timer = setInterval(tick, 5);
    try {
      const found = await rpc('work.find', { adapters: ['copilot-cli'], localOnly: true }) as { places: { work: { title: string }[] }[] };
      tick();
      assert.deepEqual(found.places.flatMap(p => p.work.map(w => w.title)), ['External']);
      observations.push({ action: 'find', probes, gap });
      const findGap = gap;
      gap = probes = 0;
      await start('history');
      tick();
      observations.push({ action: 'start', probes, gap });
      assert(Math.max(findGap, gap) < 400);
    } finally {
      clearInterval(timer);
      mock.restore();
    }
  } else if (mode === 'slow-ownership') {
    const { mock } = await import('bun:test');
    const fs = await import('node:fs');
    const fsp = await import('node:fs/promises');
    const { existsSync: exists } = fs;
    const { readdir } = fsp;
    const directory = join(run, 'data/copilot-workers');
    const rows = Array.from({ length: 100 }, (_, n) => ({
      sessionId: crypto.randomUUID(), cwd: '/synthetic/project', title: `Task ${n}`, updatedAt: new Date().toISOString(),
    }));
    writeFileSync(join(run, 'home/copilot-list.json'), JSON.stringify(rows));
    let probes = 0;
    let listings = 0;
    mock.module('node:fs', () => ({ ...fs, existsSync(path: string) {
      if (String(path).startsWith(directory + '/')) { probes++; Bun.sleepSync(12); }
      return exists(path);
    } }));
    mock.module('node:fs/promises', () => ({ ...fsp, async readdir(path: string, ...args: unknown[]) {
      if (path === directory) { listings++; await Bun.sleep(12); }
      return Reflect.apply(readdir, fsp, [path, ...args]);
    } }));
    let last = performance.now();
    let gap = 0;
    const tick = () => {
      const now = performance.now();
      gap = Math.max(gap, now - last);
      last = now;
    };
    const timer = setInterval(tick, 1);
    try {
      const found = await rpc('work.find', { adapters: ['copilot-cli'], localOnly: true }) as { places: { work: unknown[] }[] };
      tick();
      const visible = found.places.flatMap(p => p.work).length;
      observations.push({ probes, listings, gap, visible });
      assert.equal(visible, 20);
      assert.equal(probes, 0);
      assert.equal(listings, 1);
    } finally {
      clearInterval(timer);
      mock.restore();
    }
  } else if (mode === 'slow-start-realpath' || mode === 'slow-start-stat') {
    const directory = join(run, 'workspace');
    const alias = join(run, 'workspace-alias');
    symlinkSync(directory, alias);
    const method = mode === 'slow-start-realpath' ? 'realpath' : 'stat';
    const invalidFolder = join(run, 'file');
    writeFileSync(invalidFolder, 'Synthetic file');
    const refused = await rpc('work.start', {
      adapter: 'copilot-cli',
      place: { machine: hostname(), folder: invalidFolder, name: 'Synthetic file' },
      title: 'Invalid execution folder',
      model: 'synthetic-effort-model',
      effort: 'medium',
      message: 'Never delivered',
    }) as Result<WorkStarted>;
    assert(!refused.ok && refused.reason === 'invalid_place', JSON.stringify(refused));
    assert(!existsSync(join(directory, 'calls.jsonl')), 'File rejection must precede CLI startup');

    await observeSlowFile(run, method === 'realpath' ? alias : directory, method, async () => {
      const started = await start('history', alias);
      assert.equal(started.execution?.directory, directory);
      assert.equal(calls().filter(call => call.method === 'session.send').length, 1);
      const status = await rpc('work.status', {
        ref: started.ref, receipt: started.receipt,
      }) as Result<{ status?: string; lastReply?: string }>;
      assert(status.ok && status.value.status === 'done', JSON.stringify(status));
      assert.equal(status.value.lastReply, 'HISTORY_REPLY');
      observations.push({ method, canonicalExecution: true, refusedFile: true, status: status.value.status });
    });
  } else if (mode.startsWith('slow-start-record-')) {
    const method = mode.slice('slow-start-record-'.length);
    assert(method === 'mkdir' || method === 'writeFile' || method === 'rename');
    const directory = join(run, 'data/copilot-workers');
    const temporary = (target: unknown) =>
      typeof target === 'string' && target.startsWith(directory + '/') &&
      /^[0-9a-f-]{36}\.json(?:\.[0-9a-f-]{36})?\.tmp$/.test(target.slice(directory.length + 1));
    await observeSlowFile(run, method === 'mkdir' ? directory : temporary, method, async () => {
      const work = await start('history');
      assert(work.receipt);
      const file = join(directory, `${work.ref.id}.json`);
      const record = JSON.parse(readFileSync(file, 'utf8'));
      assert.deepEqual(record.work.receipt, work.receipt);
      assert.equal(record.work.ref.id, work.ref.id);
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.equal(calls().filter(call => call.method === 'session.send').length, 1);
      const terminal = await rpc('work.status', {
        ref: work.ref, receipt: work.receipt,
      }) as Result<{ status: string; lastReply?: string }>;
      assert(terminal.ok && terminal.value.status === 'done', JSON.stringify(terminal));
      assert.equal(terminal.value.lastReply, 'HISTORY_REPLY');
      assert(!readdirSync(directory).some(name => name.endsWith('.tmp')));
      observations.push({ method, receiptSaved: true, inputs: 1, status: terminal.value.status });
    });
  } else if (mode === 'slow-withdraw-present' || mode === 'slow-withdraw-missing') {
    const work = await start('history');
    assert(work.receipt);
    const terminal = await rpc('work.status', {
      ref: work.ref, receipt: work.receipt,
    }) as Result<{ status: string }>;
    assert(terminal.ok && terminal.value.status === 'done', JSON.stringify(terminal));

    const present = mode === 'slow-withdraw-present';
    const inputId = present ? work.receipt.inputId : 'synthetic-foreign-input';
    const owned = join(run, 'data/copilot-workers');
    const receipt = join(owned, 'receipts', work.ref.id, `${encodeURIComponent(inputId)}.json`);
    assert.equal(existsSync(receipt), present);
    ws?.close();
    await app!.cleanup();
    app = undefined;

    const workerFile = join(owned, `${work.ref.id}.json`);
    const record = JSON.parse(readFileSync(workerFile, 'utf8'));
    assert.equal(record.snapshot.status, 'done');
    if (present) {
      delete record.snapshot.inputs[inputId];
      writeFileSync(workerFile, JSON.stringify(record));
    }
    assert(!Object.hasOwn(record.snapshot.inputs, inputId));
    await connect();

    const queueCalls = () => calls().filter(call => call.method.startsWith('session.queue.'));
    const before = queueCalls();
    await observeSlowFile(run, receipt, 'access', async () => {
      const reply = await rpc('work.withdraw', { ref: work.ref, queuedSubmissionId: inputId }) as
        Result<{ queuedSubmissionId: string; withdrawn: boolean; reason?: string }>;
      if (present) {
        assert.deepEqual(reply, {
          ok: true,
          value: { queuedSubmissionId: inputId, withdrawn: false, reason: 'not_queued' },
        });
      } else {
        assert(!reply.ok && reply.reason === 'not_found', JSON.stringify(reply));
      }
      assert.deepEqual(queueCalls(), before);
      observations.push({ receiptPresent: present, queueCallsUnchanged: true, outcome: reply });
    });
  } else if (mode.startsWith('slow-archive-') || mode.startsWith('slow-unarchive-')) {
    const archive = mode.startsWith('slow-archive-');
    const method = mode.split('-')[2];
    assert(method === 'stat' || method === 'writeFile' || method === 'utimes' || method === 'rename');
    const work = await start('history');
    const terminal = await rpc('work.status', { ref: work.ref, receipt: work.receipt }) as Result<{ status: string }>;
    assert(terminal.ok && terminal.value.status === 'done', JSON.stringify(terminal));
    const ref = { adapter: work.ref.adapter, id: work.ref.id };
    const file = join(run, 'data/copilot-workers', `${ref.id}.json`);
    const archiveName = 'neo.session.archive';
    const unarchiveName = 'neo.session.unarchive';
    if (!archive) {
      assert.deepEqual(await rpc(archiveName, { ref }), { ok: true, value: { archived: true } });
    }
    const fixed = new Date('2024-01-02T03:04:05.000Z');
    utimesSync(file, fixed, fixed);
    const { mtimeMs } = statSync(file);
    const serialized = () => JSON.parse(readFileSync(file, 'utf8'));
    const before = serialized();
    assert.equal(before.archived === true, !archive);
    const name = archive ? archiveName : unarchiveName;
    const flag = archive ? 'archived' : 'unarchived';
    const temporary = (target: unknown) =>
      typeof target === 'string' && target.startsWith(file + '.') && target.endsWith('.tmp');
    const target = method === 'stat' ? file : method === 'utimes' ?
      (path: unknown) => path === file || temporary(path) : temporary;
    const readTimestamp = statSync;
    await observeSlowFile(run, target, method, async () => {
      const result = await rpc(name, { ref });
      assert.deepEqual(result, { ok: true, value: { [flag]: true } });
      const after = serialized();
      assert.equal(after.archived === true, archive);
      const mtimeAfter = readTimestamp(file).mtimeMs;
      assert.equal(mtimeAfter, mtimeMs);
      observations.push({ name, flag, mtimeBefore: mtimeMs, mtimeAfter });
    });
    assert.equal(statSync(file).mtimeMs, mtimeMs);
    const after = serialized();
    delete before.archived;
    assert.deepEqual(after, { ...before, ...(archive ? { archived: true } : {}) });
    assert.deepEqual(await rpc(name, { ref }), { ok: true, value: { [flag]: false } });
    assert.deepEqual(serialized(), after);
    assert.equal(statSync(file).mtimeMs, mtimeMs);
  } else if (mode === 'slow-receipt') {
    const work = await start('history');
    assert(work.receipt);
    const receipt = work.receipt;
    const path = join(run, 'data/copilot-workers/receipts', work.ref.id, `${encodeURIComponent(receipt.inputId)}.json`);
    const status = await observeSlowFile(run, path, 'readFile', () =>
      rpc('work.status', { ref: work.ref, receipt })
    ) as Result<{ lastReply?: string }>;
    assert(status.ok && status.value.lastReply === 'HISTORY_REPLY', JSON.stringify(status));
  } else if (mode === 'slow-worker-record') {
    const work = await start('history');
    const recordPath = join(run, 'data/copilot-workers', `${work.ref.id}.json`);
    const { mock } = await import('bun:test');
    const fs = await import('node:fs');
    const fsp = await import('node:fs/promises');
    const { existsSync, readFileSync } = fs;
    const { access, readFile } = fsp;
    const delayMs = 1200;
    let syncChecks = 0;
    let asyncChecks = 0;
    mock.module('node:fs', () => ({
      ...fs,
      existsSync(path: string) {
        if (path === recordPath) { syncChecks++; Bun.sleepSync(delayMs); }
        return existsSync(path);
      },
      readFileSync(path: string, ...options: unknown[]) {
        if (path === recordPath) { syncChecks++; Bun.sleepSync(delayMs); }
        return Reflect.apply(readFileSync, fs, [path, ...options]);
      },
    }));
    mock.module('node:fs/promises', () => ({
      ...fsp,
      async access(path: string, ...options: unknown[]) {
        if (path === recordPath) { asyncChecks++; await Bun.sleep(delayMs); }
        return Reflect.apply(access, fsp, [path, ...options]);
      },
      async readFile(path: string, ...options: unknown[]) {
        if (path === recordPath) { asyncChecks++; await Bun.sleep(delayMs); }
        return Reflect.apply(readFile, fsp, [path, ...options]);
      },
    }));
    let last = performance.now();
    let gap = 0;
    const tick = () => {
      const now = performance.now();
      gap = Math.max(gap, now - last);
      last = now;
    };
    const timer = setInterval(tick, 5);
    try {
      const found = await rpc('work.find', { adapters: ['copilot-cli'], localOnly: true }) as { places: { work: { ref: { id: string }; title: string }[] }[] };
      tick();
      const copies = found.places.flatMap(place => place.work).filter(item => item.ref.id === work.ref.id);
      assert.deepEqual(copies.map(item => item.title), ['Synthetic Copilot work']);
      const find = { gap, syncChecks, asyncChecks };
      gap = syncChecks = asyncChecks = 0;
      const status = await rpc('work.status', { ref: work.ref, receipt: work.receipt }) as Result<{ lastReply?: string }>;
      tick();
      assert(status.ok && status.value.lastReply === 'HISTORY_REPLY', JSON.stringify(status));
      const detail = { gap, syncChecks, asyncChecks };
      observations.push({ find, detail });
      assert(find.syncChecks + find.asyncChecks >= 1);
      assert(detail.syncChecks + detail.asyncChecks >= 2);
      assert(Math.max(find.gap, detail.gap) < 500, JSON.stringify({ find, detail }));
      assert.equal(find.syncChecks + detail.syncChecks, 0);
    } finally {
      clearInterval(timer);
      mock.restore();
    }
  } else if (mode === 'boundary') {
    const work = await start('history');
    const file = join(run, 'data/copilot-workers', work.ref.id, 'session-state', work.ref.id, 'events.jsonl');
    appendFileSync(file, JSON.stringify({ type: 'assistant.message', timestamp: new Date().toISOString(), data: { messageId: 'boundary-turn', content: 'BOUNDARY'.repeat(600) } }) + '\n');
    const boundary = readFileSync(file).length;
    const hidden = { type: 'unknown.fixture', timestamp: new Date().toISOString(), data: {}, padding: '' };
    hidden.padding = 'x'.repeat(262000 - Buffer.byteLength(JSON.stringify(hidden) + '\n'));
    appendFileSync(file, JSON.stringify(hidden) + '\n');
    const page = await rpc('work.read', { sessionId: work.ref.id, before: 10, after: 10 }) as Result<import('../../../packages/daemon/src/storage/work-turn-page.ts').WorkTurnPage>;
    assert(page.ok && page.value.nextCursor, JSON.stringify(page));
    assert.deepEqual(page.value.turns, []);
    const older = await rpc('work.read', { sessionId: work.ref.id, before: 10, after: 10, cursor: page.value.nextCursor }) as typeof page;
    assert(older.ok); assert(older.value.turns.some(t => t.messageId === 'assistant:boundary-turn'), JSON.stringify(older));
    assert.equal(page.value.nextCursor.before, boundary);
    const status = await rpc('work.status', { ref: work.ref, receipt: work.receipt }) as Result<{ lastReply?: string }>;
    assert(status.ok && status.value.lastReply === 'HISTORY_REPLY');
  } else if (mode === 'emoji') {
    const work = await start('history');
    const file = join(run, 'data/copilot-workers', work.ref.id, 'session-state', work.ref.id, 'events.jsonl');
    appendFileSync(file, JSON.stringify({ type: 'assistant.message', timestamp: new Date().toISOString(), data: { messageId: 'emoji-edge', content: `${'a'.repeat(3999)}😀 and more` } }) + '\n');
    const page = await rpc('work.read', { sessionId: work.ref.id, before: 0, after: 0 }) as Result<import('../../../packages/daemon/src/storage/work-turn-page.ts').WorkTurnPage>;
    assert(page.ok, JSON.stringify(page));
    const turn = page.value.turns.at(-1);
    assert.equal(turn?.messageId, 'assistant:emoji-edge');
    assert.equal(turn?.textComplete, false);
    assert(!/[\uD800-\uDFFF\uFFFD]$/.test(turn?.text ?? ''), `clipped text ends in ${JSON.stringify(turn?.text.slice(-2))}`);
    assert.equal(turn?.text, 'a'.repeat(3999));
  } else if (mode === 'search') {
    writeFileSync(join(run, 'home/copilot-list.json'), JSON.stringify([
      ...Array.from({ length: 25 }, (_, n) => ({ sessionId: `new-${n}`, cwd: '/synthetic/copilot-project', title: `New item ${n}`, updatedAt: new Date().toISOString() })),
      { sessionId: 'old-match', cwd: '/synthetic/copilot-project', title: 'Rare target', updatedAt: '2026-01-01T00:00:00Z' },
    ]));
    const found = await rpc('work.find', { adapters: ['copilot-cli'], text: 'Rare target', localOnly: true }) as { places: { work: { ref: { id: string } }[] }[] };
    assert.deepEqual(found.places.flatMap(p => p.work).map(w => w.ref.id), ['old-match']);
  } else if (mode === 'peek') {
    const work = await start('hold');
    const before = calls();
    const record = join(run, 'data/copilot-workers', `${work.ref.id}.json`);
    const stored = readFileSync(record);
    writeFileSync(join(run, 'workspace/block-ping'), 'withhold ping reply');
    const found = await rpc('work.find', { adapters: ['copilot-cli'], localOnly: true }) as { places: { work: { ref: { id: string }; status: string }[] }[] };
    assert.equal(found.places.flatMap(p => p.work).find(w => w.ref.id === work.ref.id)?.status, 'running');
    assert.equal(calls().filter(c => c.method === 'ping').length, before.filter(c => c.method === 'ping').length);
    assert(!calls().some(c => c.method === 'runtime.shutdown'));
    process.kill(before[0].pid, 0);
    assert.deepEqual(readFileSync(record), stored);
    renameSync(join(run, 'workspace/block-ping'), join(run, 'workspace/block-ping.released'));
    const sent = await rpc('work.send', { ref: work.ref, message: 'finish' }) as Result<unknown>; assert(sent.ok);
    const status = await rpc('work.status', { ref: work.ref, receipt: work.receipt }) as Result<{ status: string; lastReply?: string }>;
    assert(status.ok && status.value.status === 'done' && status.value.lastReply === 'FIRST_REPLY');
  } else if (mode === 'external-failure') {
    const work = await start('history');
    await restart();
    writeFileSync(join(run, 'home/copilot-list-failure'), 'fail');
    const found = await rpc('work.find', { adapters: ['copilot-cli'], localOnly: true }) as { places: { work: { ref: { id: string }; status: string; watchHint?: string }[] }[] };
    const owned = found.places.flatMap(p => p.work).find(w => w.ref.id === work.ref.id);
    assert(owned && owned.status === 'done' && owned.watchHint?.includes('External Copilot discovery unavailable'));
    assert(!calls().some(c => c.method === 'session.resume'));
  } else {
  const work = await start('history');
  const blocked = await start('permission');
  const recordFile = join(run, 'data/copilot-workers', `${work.ref.id}.json`);
  const originalRecord = JSON.parse(readFileSync(recordFile, 'utf8'));
  const duplicates = Array.from({ length: 25 }, () => {
    const id = crypto.randomUUID();
    const record = structuredClone(originalRecord); record.work.ref.id = id; record.work.lastActivityAt = 1;
    writeFileSync(join(run, 'data/copilot-workers', `${id}.json`), JSON.stringify(record));
    return { sessionId: id, cwd: '/synthetic/copilot-project', title: 'Owned duplicate', updatedAt: new Date().toISOString() };
  });
  writeFileSync(join(run, 'home/copilot-list.json'), JSON.stringify([
    ...duplicates,
    { sessionId: blocked.ref.id, cwd: '/synthetic/copilot-project', title: 'Wrong blocked title', updatedAt: '2026-01-01T00:00:00Z' },
    { sessionId: work.ref.id, cwd: '/synthetic/copilot-project', title: 'Wrong external title', updatedAt: new Date().toISOString() },
    { sessionId: 'external-read-only', cwd: '/synthetic/copilot-project', title: 'External task', updatedAt: '2026-01-01T00:00:00Z' },
  ]));
  const read = await rpc('work.read', { sessionId: work.ref.id, before: 10, after: 10 }) as Result<{ turns: { messageId: string; role: string; text: string }[] }>;
  assert(read.ok, JSON.stringify(read));
  assert.deepEqual(read.value.turns.map(t => t.role), ['user', 'tool', 'tool', 'assistant']);
  assert.equal(read.value.turns.at(-1)?.text, 'HISTORY_REPLY');
  const space = await rpc('work.find', { adapters: ['copilot-cli'], location: 'space:unrelated-space', localOnly: true }) as { places: unknown[] };
  assert.deepEqual(space.places, []);
  const found = await rpc('work.find', { adapters: ['copilot-cli'], includeClosed: true, localOnly: true }) as { places: { work: { ref: { id: string }; status: string; title: string }[] }[] };
  const items = found.places.flatMap(p => p.work);
  assert.deepEqual(items.filter(w => w.ref.id === work.ref.id).map(w => [w.title, w.status]), [['Synthetic Copilot work', 'done']]);
  assert.equal(items.find(w => w.ref.id === blocked.ref.id)?.status, 'needs_you');
  assert.deepEqual(items.filter(w => w.ref.id === 'external-read-only').map(w => w.title), ['External task']);
  const prior = calls().length;
  await restart();
  assert.deepEqual(await rpc('work.read', { sessionId: work.ref.id, before: 10, after: 10 }), read);
  assert(!calls().slice(prior).some(c => ['session.resume', 'session.create', 'session.send'].includes(c.method)));
  const transcript = join(run, 'data/copilot-workers', work.ref.id, 'session-state', work.ref.id, 'events.jsonl');
  for (let n = 0; n < 30; n++) appendFileSync(transcript, JSON.stringify({ type: 'assistant.message', timestamp: new Date().toISOString(), data: { messageId: `page-${n}`, content: 'P'.repeat(5000) } }) + '\n');
  appendFileSync(transcript, '{"partial":');
  const page = await rpc('work.read', { sessionId: work.ref.id, before: 1, after: 1 }) as Result<import('../../../packages/daemon/src/storage/work-turn-page.ts').WorkTurnPage>;
  assert(page.ok && page.value.nextCursor, JSON.stringify(page));
  assert.equal(page.value.turns[0].messageId, 'assistant:page-27');
  assert.equal(page.value.turns[0].text.length, 4000);
  assert.equal(page.value.turns[0].textComplete, false);
  const older = await rpc('work.read', { sessionId: work.ref.id, before: 1, after: 1, cursor: page.value.nextCursor }) as typeof page;
  assert(older.ok); assert.equal(older.value.turns.at(-1)?.messageId, 'assistant:page-26');
  renameSync(transcript, transcript + '.preserved'); writeFileSync(transcript, '{}\n');
  const stale = await rpc('work.read', { sessionId: work.ref.id, cursor: page.value.nextCursor }) as typeof page;
  assert(stale.ok && stale.value.availability === 'reply_unavailable');
  const receipt = await rpc('work.status', { ref: work.ref, receipt: work.receipt }) as Result<{ lastReply?: string }>;
  assert(receipt.ok && receipt.value.lastReply === 'HISTORY_REPLY');
  const external = await rpc('work.send', { ref: { adapter: 'copilot-cli', id: 'external-read-only' }, message: 'must not send' }) as Result<unknown>;
  assert(!external.ok && external.reason === 'not_found');
  const discoveryCalls = readFileSync(join(run, 'home/calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line).method);
  assert(discoveryCalls.includes('session.list'));
  assert(!discoveryCalls.some(method => ['session.create', 'session.resume', 'session.send'].includes(method)));
  observations.push({ discoveryCalls });
  }
  console.log(`PASS (${mode}): owned Copilot work.read/find through isolated daemon; evidence ${run}/evidence/observed.json`);
} finally {
  ws?.close(); await app?.cleanup(); globalThis.fetch = network;
  const ownedPids = existsSync(join(run, 'workspace/calls.jsonl')) ? calls().map(c => c.pid) : [];
  const listedPids = existsSync(join(run, 'home/calls.jsonl')) ? readFileSync(join(run, 'home/calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line).pid) : [];
  const pids = [...new Set([...ownedPids, ...listedPids])];
  await new Promise(done => setTimeout(done, 100));
  const remaining = pids.filter(pid => { try { process.kill(pid, 0); return true; } catch { return false; } });
  observations.push({ ownedPids, listedPids: [...new Set(listedPids)], remaining });
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(observations, null, 2));
  assert.deepEqual(remaining, []);
}
