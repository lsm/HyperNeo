import * as ffi from 'bun:ffi';
import { startDaemonLagDiagnostics } from '../../../packages/daemon/src/lib/event-loop-lag.ts';
import { subscribeToStructuredLogs } from '../../../packages/daemon/src/lib/logger.ts';
import { spyOn } from 'bun:test';
import * as fs from 'node:fs';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import assert from 'node:assert/strict';
import { mkdir, writeFile, unlink, rename, symlink, truncate } from 'node:fs/promises';
import { existsSync, read } from 'node:fs';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoPublicationRepository } from '../../../packages/daemon/src/storage/repositories/neo-publication-repository.ts';
import { waitForSdkBodyCopy } from './wait-for-sdk-body-copy.ts';

const run = process.argv[2];
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
await mkdir(join(run, 'evidence'), { recursive: true });
const workspace = join(run, 'workspace');
await mkdir(workspace);
await writeFile(join(run, 'bin/gh'), '#!/bin/sh\nexit 73\n', { mode: 0o755 });
const report = join(workspace, 'report.md');
const original = '# Version A 🦊\n';
const changed = '# Version B 🦊\n';
await writeFile(report, original);
await writeFile(join(workspace, 'notes.txt'), 'plain text');
await writeFile(join(workspace, 'shot.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64'));
await writeFile(join(workspace, 'empty.txt'), '');
await writeFile(join(workspace, 'locked.txt'), 'private', { mode: 0 });
await writeFile(join(run, 'home/probe.txt'), 'home text');
await writeFile(join(workspace, 'large.txt'), '');
await truncate(join(workspace, 'large.txt'), 2 * 1024 * 1024 + 1);
await writeFile(join(workspace, 'bad.txt'), Buffer.concat([Buffer.from('ok'.repeat(2000)), Buffer.from([255])]));
await writeFile(join(workspace, 'unsupported.pdf'), '%PDF synthetic');
await writeFile(join(workspace, '.env.txt'), 'synthetic secret');
await symlink(report, join(workspace, 'linked.md'));
const chunked = Buffer.from('🦊 text\n'.repeat(50000));
await writeFile(join(workspace, 'chunked.txt'), chunked);
const delay = join(run, 'delay-open');
const preload = join(run, 'slow-open.ts');
await writeFile(preload, `
  import * as ffi from 'bun:ffi';
  import { existsSync, unlinkSync } from 'node:fs';
  import { spyOn } from 'bun:test';
  const load = ffi.dlopen;
  const marker = ${JSON.stringify(delay)};
  spyOn(ffi, 'dlopen').mockImplementation((path, definitions) => {
    const loaded = load(path, definitions);
    if (definitions.openat) {
      const open = loaded.symbols.openat;
      loaded.symbols.openat = (...args) => {
        if (existsSync(marker)) {
          unlinkSync(marker);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1350);
        }
        return open(...args);
      };
    }
    return loaded;
  });
`);
const NativeWorker = globalThis.Worker;
globalThis.Worker = class extends NativeWorker {
  constructor(url, options) {
    super(url, String(url).endsWith('artifact-open-worker.ts') ? { ...options, preload: [preload] } : options);
  }
};
const load = ffi.dlopen;
const library = spyOn(ffi, 'dlopen').mockImplementation((path, definitions) => {
  const loaded = load(path, definitions);
  if (definitions.openat) {
    const open = loaded.symbols.openat;
    loaded.symbols.openat = (...args) => {
      if (existsSync(delay)) {
        fs.unlinkSync(delay);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1350);
      }
      return open(...args);
    };
  }
  return loaded;
});
const app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }), disableWorktrees: true }, standalone: false, verbose: false });
let ws: WebSocket | undefined;
const evidence: Record<string, unknown> = {};
try {
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  await app.db.createSession({ id: 'worker', title: 'Synthetic', workspacePath: workspace, createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: { model: 'synthetic' }, metadata: {} } as never);
  const db = app.db.getDatabase();
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
    INSERT INTO sessions(id,title,workspace_path,created_at,last_active_at,status,config,metadata)
    SELECT 'past-'||i,'Synthetic','synthetic','now','now','archived','{}','{}' FROM n`);
  const uuid = crypto.randomUUID();
  const text = ['report.md', report, join(workspace, 'shot.png'), `file://${report}`, '~/probe.txt', 'empty.txt', 'notes.txt', 'locked.txt', 'large.txt', 'bad.txt', 'unsupported.pdf', '.env.txt', 'linked.md', 'chunked.txt', '../escape.md', 'gone/report.md'].map(p => `\`${p}\``).join('\n');
  app.db.getSDKMessageRepo().saveSDKMessage('worker', { type: 'assistant', uuid, session_id: 'worker', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text }] } } as never);
  const source = db.prepare('SELECT id FROM sdk_messages WHERE session_id = ? AND sdk_uuid = ?').get('worker', uuid) as { id: string };
  const conversationId = crypto.randomUUID();
  const neoId = `neo:${conversationId}`;
  const neoWorkspace = join(run, 'neo-workspace');
  await mkdir(neoWorkspace);
  await writeFile(join(neoWorkspace, 'report.md'), '# Public reply report\n');
  await app.db.createSession({ id: neoId, title: 'Synthetic Neo', workspacePath: neoWorkspace, createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: {}, metadata: {} } as never);
  const neo = new NeoRepository(db);
  neo.reserveBinding({ sessionId: neoId, kind: 'neo', projectId: null });
  const publicationId = crypto.randomUUID();
  assert(new NeoPublicationRepository(db).append({ conversationId, publicationId, shortText: 'Read the report', fullText: 'Read `report.md`.', links: [] }).accepted);
  await waitForSdkBodyCopy(db);
  const work = new NeoAskTodoRepository(db);
  work.openMatter({ id: 'ask', projectId: null, sessionId: neoId, originMessageId: null, title: 'Synthetic', request: 'Synthetic', createdAt: 1 });
  work.addTodo('todo', 'ask', { title: 'Read `report.md`', doneWhen: '', check: null, instruction: '', named: null }, 1);
  const sessions = new NeoTodoSessionRepository(db);
  sessions.create('todo', { verb: 'start', adapter: 'hyperneo', place: { machine: 'local', name: 'Synthetic', folder: workspace } });
  sessions.recordRef('todo', { adapter: 'hyperneo', id: 'worker', daemon: 'remote' });
  const counts = () => [db.prepare('SELECT COUNT(*) AS n FROM artifact_files').get(), db.prepare('SELECT COUNT(*) AS n FROM artifact_file_identity').get()];
  const before = counts();
  assert.equal(existsSync(join(run, 'data/artifacts')), false);
  ws = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`);
  await new Promise((resolve, reject) => { ws!.onopen = resolve; ws!.onerror = reject; });
  type Result = { accepted: boolean; reason?: string; kind?: string; version?: string; data?: string; nextOffset?: number; byteLength?: number; complete?: boolean };
  const call = (input: object) => new Promise<Result>((resolve, reject) => {
    const id = crypto.randomUUID();
    const timeout = setTimeout(() => reject(new Error('RPC timeout')), 10000);
    ws!.onmessage = event => { const reply = JSON.parse(String(event.data)); if ((reply.requestId ?? reply.id) !== id) return; clearTimeout(timeout); reply.error ? reject(new Error(JSON.stringify(reply.error))) : resolve(reply.data); };
    ws!.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method: 'operation.invoke', data: { name: 'file.reference.read', input }, timestamp: new Date().toISOString(), version: '1.0.0' }));
  });
  const input = (reference: string, extra = {}) => ({ sourceMessageOrCard: { kind: 'message', id: source.id }, reference, ...extra });
  const tap = (reference: string, extra = {}) => call(input(reference, extra));
  const noConversation = await call({ sourceMessageOrCard: { kind: 'publication', id: publicationId }, reference: 'report.md' });
  assert.equal(noConversation.reason, 'source_unavailable');
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM neo_conversation').get() as { n: number }).n, 0);
  assert.equal(neo.conversationId(), conversationId);
  const publication = await call({ sourceMessageOrCard: { kind: 'publication', id: publicationId }, reference: 'report.md' });
  assert.equal(publication.accepted, true);
  assert.equal(Buffer.from(publication.data!, 'base64').toString(), '# Public reply report\n');
  evidence.unlinkedPublication = true;
  for (const extra of [{}, { maxBytes: 0 }])
    assert.deepEqual(await call({ sourceMessageOrCard: { kind: 'todo', id: 'todo' }, reference: 'report.md', ...extra }), { accepted: false, reason: 'owner_unavailable' });
  for (const ref of [report, `file://${report}`]) assert.equal(Buffer.from((await tap(ref)).data!, 'base64').toString(), original);
  assert.equal(Buffer.from((await tap('~/probe.txt')).data!, 'base64').toString(), 'home text');
  assert.deepEqual(await tap('empty.txt'), { accepted: true, path: join(workspace,'empty.txt'), kind: 'text', version: (await tap('empty.txt')).version, byteLength: 0, nextOffset: 0, complete: true, data: '' });
  const controlStart = performance.now();
  const control = await tap('report.md');
  const controlMs = performance.now() - controlStart;
  const stop = startDaemonLagDiagnostics(app.messageHub, () => {});
  const reports: Record<string, unknown>[] = [];
  const unsubscribe = subscribeToStructuredLogs(event => {
    if (event.message === 'event_loop.lag_activity') reports.push(event.metadata);
  });
  try {
    await writeFile(delay, 'once');
    const began = performance.now();
    assert.deepEqual(await tap('report.md'), control);
    assert.equal(existsSync(delay), false);
    const elapsedMs = performance.now() - began;
    await new Promise(done => setTimeout(done, 300));
    const report = reports.find(item => Number(item.lagMs) >= 1000);
    console.log(JSON.stringify({ elapsedMs, lagMs: report?.lagMs ?? 0, phase: report?.longestSyncPhase }));
    assert(elapsedMs >= 1300);
    assert.equal(report, undefined);
  } finally {
    unsubscribe();
    stop();
    library.mockRestore();
    globalThis.Worker = NativeWorker;
  }
  const inode = fs.statSync(report, { bigint: true }).ino.toString();
  const stat = fs.fstatSync;
  let direct = 0;
  const probe = spyOn(fs, 'fstatSync').mockImplementation((fd, options) => {
    const info = stat(fd, options);
    if (info.ino.toString() === inode) {
      direct++;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
    return info;
  });
  const start = performance.now();
  const a = await tap('report.md');
  const elapsedMs = performance.now() - start;
  probe.mockRestore();
  assert.deepEqual(a, control);
  console.log(JSON.stringify({direct, elapsedMs, controlMs}));
  assert.equal(a.accepted, true);
  assert.equal(a.kind, 'markdown');
  assert.equal(Buffer.from(a.data!, 'base64').toString(), original);
  assert.deepEqual(await tap('report.md', { maxBytes: 0 }), { ...a, nextOffset: 0, complete: false, data: '' });
  assert.deepEqual(await tap('empty.txt', { maxBytes: 0 }), await tap('empty.txt'));
  await writeFile(report, changed);
  assert.equal((await tap('report.md', { version: a.version })).reason, 'file_changed');
  assert.deepEqual(await tap('report.md', { version: a.version, maxBytes: 0 }), { accepted: false, reason: 'file_changed' });
  const b = await tap('report.md');
  assert.equal(b.accepted, true);
  assert.equal(Buffer.from(b.data!, 'base64').toString(), changed);
  assert.notEqual(a.version, b.version);
  await unlink(report);
  const missing = await tap('report.md');
  assert.equal(missing.reason, 'missing');
  assert.equal((await tap('gone/report.md')).reason, 'missing');
  assert.deepEqual(await tap('gone/report.md', { maxBytes: 0 }), { accepted: false, reason: 'missing' });
  const shot = await call({ sourceMessageOrCard: { kind: 'message', id: source.id }, mediaId: `ref:${join(workspace, 'shot.png')}` });
  assert.equal(shot.kind, 'image');
  assert.equal(shot.mediaType, 'image/png');
  assert.equal((await call({ sourceMessageOrCard: { kind: 'message', id: source.id }, mediaId: 'ref:other.png' })).reason, 'source_unavailable');
  evidence.mediaIdRead = shot.kind;
  evidence.readA = original;
  evidence.readB = changed;
  evidence.deleted = missing;
  assert.equal((await tap('notes.txt')).kind, 'text');
  for (const [path, reason] of [['large.txt', 'size_limit'], ['bad.txt', 'unsupported_type'], ['unsupported.pdf', 'unsupported_type'], ['.env.txt', 'forbidden'], ['linked.md', 'forbidden'], ['../escape.md', 'forbidden'], ['unmentioned.txt', 'source_unavailable'], ['locked.txt', 'unreadable']]) {
    for (const extra of [{}, { maxBytes: 0 }])
      assert.deepEqual(await tap(path, extra), { accepted: false, reason }, path);
  }
  const chunks: Buffer[] = [];
  let offset = 0;
  let version: string | undefined;
  while (true) {
    const part = await tap('chunked.txt', { offset, maxBytes: 262143, ...(version ? { version } : {}) });
    assert.equal(part.accepted, true);
    const bytes = Buffer.from(part.data!, 'base64');
    assert(bytes.length <= 262144);
    chunks.push(bytes);
    assert.equal(part.nextOffset, offset + bytes.length);
    version ??= part.version;
    assert.equal(part.version, version);
    offset = part.nextOffset!;
    if (part.complete) break;
  }
  assert.deepEqual(Buffer.concat(chunks), chunked);
  const eof = await tap('chunked.txt', { offset: chunked.length, version });
  assert.equal(eof.data, '');
  assert.equal(eof.complete, true);
  assert.equal((await tap('chunked.txt', { offset: chunked.length + 1, version })).reason, 'invalid_offset');
  await writeFile(join(workspace, 'replacement'), chunked);
  await rename(join(workspace, 'replacement'), join(workspace, 'chunked.txt'));
  assert.equal((await tap('chunked.txt', { offset: 1, version })).reason, 'file_changed');
  await rename(workspace, `${workspace}-moved`);
  try { assert.equal((await tap('notes.txt')).reason, 'missing'); }
  finally { await rename(`${workspace}-moved`, workspace); }
  const { createLiveFileRead } = await import('../../../packages/daemon/src/lib/artifacts/live-file-read.ts');
  const human = { source: 'rpc' as const, principal: 'local' as const };
  const nativeRead = promisify(read);
  await writeFile(report, original);
  db.prepare('UPDATE sessions SET workspace_path = NULL WHERE id = ?').run('worker');
  assert.equal((await tap('report.md')).reason, 'unknown_folder');
  assert.deepEqual(await tap('report.md', { maxBytes: 0 }), { accepted: false, reason: 'unknown_folder' });
  assert.equal((await tap(report)).accepted, true);
  db.prepare('UPDATE sessions SET workspace_path = ? WHERE id = ?').run(workspace, 'worker');
  const changing = createLiveFileRead(() => db, process.env.HOME, async (...args) => {
    const result = await nativeRead(...args);
    await writeFile(report, changed);
    return result;
  });
  const revoked = createLiveFileRead(() => db, process.env.HOME, async (...args) => {
    const result = await nativeRead(...args);
    db.prepare('UPDATE sdk_messages SET is_renderable = 0 WHERE id = ?').run(source.id);
    return result;
  });
  const nonHuman = createLiveFileRead(() => { throw new Error('Unauthorized storage read'); });
  for (const extra of [{}, { maxBytes: 0 }]) {
    await writeFile(report, original);
    db.prepare('UPDATE sdk_messages SET is_renderable = 1 WHERE id = ?').run(source.id);
    const request = changing.inputSchema.parse(input('report.md', extra));
    assert.equal((await call(request)).accepted, true);
    assert.deepEqual(await changing.execute(request, human), { accepted: false, reason: 'file_changed' });
    assert.deepEqual(await revoked.execute(request, human), { accepted: false, reason: 'source_unavailable' });
    assert.deepEqual(await nonHuman.execute(request, { source: 'mcp', role: 'neo' }), { accepted: false, reason: 'forbidden' });
  }
  assert.deepEqual(counts(), before);
  assert.equal(existsSync(join(run, 'data/artifacts')), false);
  evidence.chunks = chunks.length;
  evidence.noRowsOrBlobs = true;
  evidence.safetyAndReauthorization = true;
  assert.equal(direct, 0);
  evidence.passed = true;
} finally {
  ws?.close();
  await app.cleanup();
  evidence.resourcesClosed = true;
  await writeFile(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
}
console.log(JSON.stringify(evidence));
