import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { readLiveClaudeSessions, type ClaudeDesktopAdapterDeps } from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import { isClaudeDesktopLinkProtected } from '../../../packages/daemon/src/lib/drivers/claude-desktop-link-hold.ts';
import { runClaudeRemoteControlIdleOff } from '../../../packages/daemon/src/lib/drivers/claude-remote-control.ts';
import type { Result, WorkDetail } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { spawnProcess } from '../../../packages/daemon/src/lib/runtime-spawn/index.ts';
import { DevicePairingRepository } from '../../../packages/daemon/src/storage/repositories/device-pairing-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { recordWorkerStarted, workStartedSessionReads } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = process.argv.at(-1)!;
const home = join(run, 'home');
const data = join(run, 'data');
const evidence = join(run, 'evidence');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, home);
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
assert(!existsSync(data));
mkdirSync(evidence);

const fixture = fileURLToPath(
  new URL('../../../packages/daemon/tests/fixtures/claude-b1-cli.ts', import.meta.url)
);
for (const [name, setup] of [
  ['claude', ''],
  ['script', "process.argv.push('--synthetic-desktop-import');"],
]) {
  writeFileSync(join(run, 'bin', name), `#!/usr/bin/env bun\n${setup}\nawait import(${JSON.stringify(fixture)});\n`, { mode: 0o700 });
}
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const sessionsDir = join(home, 'Library/Application Support/Claude/claude-code-sessions');
const now = Date.now();
const minute = 60_000;
function seed(title: string, remote: boolean) {
  const id = crypto.randomUUID();
  for (const [command, ...args] of [
    ['claude', '-p', '--session-id', id, '-n', title, '--permission-mode', 'auto', '--', 'Known turn'],
    ['script', '-q', '/dev/null', 'claude', '--desktop', '--resume', id],
  ]) {
    const result = spawnSync(command, args, { cwd: home, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  const ref = { id: `local_${id}`, adapter: 'claude-desktop' };
  const file = join(sessionsDir, 'synthetic/account', `${ref.id}.json`);
  const record = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({
    ...record,
    lastActivityAt: now - 180 * minute,
    ...(remote ? { remoteControlUserEnabled: true, bridgeSessionIds: ['session_SyntheticIdle'] } : {}),
  }));
  return ref;
}
const publication = seed('Recently published', true);
const oldPublication = seed('Earlier publication', true);
const card = seed('Open card', true);
const oldCard = seed('Older card', true);
const closedCard = seed('Closed card', true);
const unlinked = seed('Unlinked worker', true);
const attachedWorker = seed('Worker linked from an attached daemon', true);
const expiredHold = seed('Worker with an expired attached link', true);
const attachedCard = seed('Worker on an open card from a paired daemon', true);
const attachedPublication = seed('Worker linked by a publication from a paired daemon', true);
const attachedOldCard = seed('Worker on an old open card from a paired daemon', true);
const workers = [publication, oldPublication, card, oldCard, closedCard, unlinked, attachedWorker, expiredHold, attachedCard, attachedPublication, attachedOldCard];
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(data, 'daemon.db') }),
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const outcomes: unknown[] = [];
const hub = new MessageHub({ defaultSessionId: 'global' });
let peer: WebSocketClientTransport | undefined;
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const baseRegistry = app.sessionManager.getOperationRegistry();
  const seeded = new Set(workers.map(({ id }) => id));
  const registry = createOperationRegistry(baseRegistry.entries.map((operation) => {
    if (operation.name !== 'work.status') return operation;
    return {
      ...operation,
      execute: async (input, caller) => {
        const status = await operation.execute(input, caller) as Result<WorkDetail>;
        if (!status.ok || !seeded.has(status.value.ref.id)) return status;
        return { ok: true, value: { ...status.value, remoteControl: 'on' } };
      },
    };
  }));
  app.sessionManager.setOperationRegistryProvider(() => registry);
  const caller = { source: 'rpc' as const, principal: 'local' };
  const open = await invokeOperation(registry, 'neo.open', {}, caller);
  assert(open.kind === 'completed', JSON.stringify(open));
  const sessionId = (open.value as { sessionId: string }).sessionId;
  assert.match(sessionId, /^neo:/);
  const mcp = createOperationMcpHandler(() => registry, () => ({ sessionId, role: 'neo' }));
  const invoke = async (name: string, input: unknown) => {
    const reply = await mcp({ name, input });
    assert(!reply.isError, JSON.stringify(reply));
    const value = JSON.parse(reply.content[0].text);
    outcomes.push({ name, value });
    return value;
  };
  const db = app.db.getDatabase();
  const store = new NeoAskTodoRepository(db);
  for (const ref of workers) recordWorkerStarted(db, ref);
  const publisher = join(run, 'publisher');
  for (const dir of ['home', 'data', 'tmp']) mkdirSync(join(publisher, dir), { recursive: true });
  const pairing = new DevicePairingRepository(db).createCode('daemon', 'Synthetic publisher', true, Date.now());
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'claude-desktop-link-publisher.ts'), publisher], {
    env: { NODE_ENV: 'test', HOME: join(publisher, 'home'), HYPERNEO_DATA_DIR: join(publisher, 'data'), TMPDIR: join(publisher, 'tmp'), PATH: process.env.PATH, HYPERNEO_SPACE: 'on' },
    stdin: new Blob([JSON.stringify({ ref: attachedCard, publication: attachedPublication, oldCard: attachedOldCard, code: pairing.code, url: `ws://127.0.0.1:${app.server.port}/ws` })]),
    stdout: 'inherit',
    stderr: 'inherit',
    timeout: 40_000,
  });
  assert.equal(await child.exited, 0, 'Paired card publisher failed');
  outcomes.push({ pairedCardPublishedAndRefreshed: true });
  const { code } = new DevicePairingRepository(db).createCode('daemon', 'Synthetic peer', true, Date.now());
  const base = `http://127.0.0.1:${app.server.port}`;
  const redeemed = await fetch(`${base}/pair`, {
    method: 'POST',
    body: JSON.stringify({ code, name: 'Synthetic peer' }),
  });
  assert.equal(redeemed.status, 200);
  const { credential, kind } = await redeemed.json();
  assert(kind === 'daemon' && typeof credential === 'string');
  peer = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
    createSocket: (url) => new WebSocket(url, {
      headers: { authorization: `Bearer ${credential}` },
    }),
  });
  hub.registerTransport(peer);
  await peer.connect();
  const hold = (ref: typeof attachedWorker, until: number) =>
    hub.request('operation.invoke', {
      name: 'work.remoteControl.hold', input: { ref, until },
    }).catch((error) => ({ error: String(error) }));
  const denied = await invokeOperation(registry, 'work.remoteControl.hold', {
    ref: unlinked, until: Date.now() + minute,
  }, caller);
  assert(denied.kind === 'completed');
  assert.deepEqual(denied.value, { ok: false, reason: 'forbidden' });
  const held = await hold(attachedWorker, Date.now() + 120 * minute);
  const expired = await hold(expiredHold, Date.now() - minute);
  const untrusted = await hold({ ...attachedWorker, id: 'unknown-worker' }, Date.now() + minute);
  outcomes.push({ held, expired, untrusted, denied: denied.value });
  for (const [ref, age] of [[publication, 59], [oldPublication, 60]] as const) {
    const saved = await invoke('neo.publication.publish', {
      requestId: ref.id,
      text: 'Follow this worker',
      session: `claude-desktop:${ref.id}`,
    });
    assert(saved.accepted, JSON.stringify(saved));
    db.prepare('UPDATE neo_publications SET created_at = ? WHERE publication_id = ?')
      .run(new Date(now - age * minute).toISOString(), saved.publication.publicationId);
  }
  for (const [ref, age] of [[card, 119], [oldCard, 120], [closedCard, 59]] as const) {
    store.openMatter({ id: ref.id, sessionId, projectId: null, originMessageId: null, title: ref.id, request: 'Follow the question worker', createdAt: now - age * minute });
    const saved = await invoke('neo.question.ask', {
      askId: ref.id, kind: 'reply', text: 'What should the worker do?', sourceSession: ref,
      retireWhen: { pack: 'core', kind: 'evidence', params: { path: join(run, 'not-created') } },
    });
    assert(saved.ok && saved.question.sourceSession.link === null, JSON.stringify(saved));
    db.prepare('UPDATE neo_questions SET created_at = ? WHERE id = ?')
      .run(now - age * minute, saved.question.id);
    if (ref === closedCard) assert(store.answerQuestion(saved.question, 'Continue', 'chat', now));
  }
  let sweepAt = now;
  const deps: ClaudeDesktopAdapterDeps = {
    sessionsDir,
    projectsDir: join(home, '.claude/projects'),
    homeDir: home,
    machine: 'synthetic',
    processCap: workers.length,
    spawn: spawnProcess,
    liveSessions: () => readLiveClaudeSessions(spawnProcess),
    folderExists: existsSync,
    makeFolder: mkdirSync,
    gitCheckout: async () => null,
    newId: () => crypto.randomUUID(),
    now: () => sweepAt,
    sleep: async () => {},
    trustedWorker: (id) => app.db.gateway.call(workStartedSessionReads, 'trustedWorker', { adapter: 'claude-desktop', id }),
    linkedSession: (id, at) => isClaudeDesktopLinkProtected(app.db.gateway, id, at),
  };
  const sweep = await runClaudeRemoteControlIdleOff(deps);
  outcomes.push({ sweep });
  async function observeStatus(ref: typeof attachedWorker, remoteControl: boolean) {
    const result = await invokeOperation(baseRegistry, 'work.status', { ref }, caller);
    assert(result.kind === 'completed', JSON.stringify(result));
    const status = result.value as Result<WorkDetail>;
    assert(status.ok, JSON.stringify(status));
    assert.equal(status.value.remoteLink, undefined);
    const record = JSON.parse(readFileSync(join(sessionsDir, 'synthetic/account', `${ref.id}.json`), 'utf8'));
    outcomes.push({ title: status.value.title, remoteControl: record.remoteControlUserEnabled });
    assert.equal(record.remoteControlUserEnabled, remoteControl, status.value.title);
  }
  for (const [ref, remoteControl] of [[attachedCard, true], [attachedPublication, true], [attachedOldCard, false], [attachedWorker, true], [expiredHold, false], [publication, true], [card, true], [oldPublication, false], [oldCard, false], [closedCard, false], [unlinked, false]] as const)
    await observeStatus(ref, remoteControl);
  assert.deepEqual(sweep, { ok: true, value: { requested: 6 } });
  assert.deepEqual(held, { ok: true });
  assert.deepEqual(expired, { ok: false, reason: 'expired' });
  assert.deepEqual(untrusted, { ok: false, reason: 'not_found' });
  await peer.close();
  sweepAt = Date.now() + 2 * minute;
  const later = await runClaudeRemoteControlIdleOff(deps);
  outcomes.push({ afterHoldExpired: later });
  assert.deepEqual(later, { ok: true, value: { requested: 5 } });
  await observeStatus(attachedCard, false);
  await observeStatus(attachedPublication, false);
  await observeStatus(attachedWorker, false);
  console.log('Remote Control kept: 5. First idle shutoffs: 6. Second idle shutoffs: 5. Attached card and publication holds expired without renewal.');
} finally {
  await peer?.close();
  hub.cleanup();
  await app.cleanup();
  writeFileSync(join(evidence, 'observed.json'), JSON.stringify(outcomes, null, 2));
}
