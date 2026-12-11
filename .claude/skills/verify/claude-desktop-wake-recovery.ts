import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import {
  sharedLiveSessions,
  type ClaudeDesktopAdapterDeps,
} from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import {
  desktopHelperTitle,
  runClaudeHelperUnarchive,
} from '../../../packages/daemon/src/lib/drivers/claude-remote-control.ts';
import type { Result, WorkDetail } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { spawnProcess } from '../../../packages/daemon/src/lib/runtime-spawn/index.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF } from '../../../packages/prompts/src/mod.ts';

const run = process.argv.at(-1)!;
const home = join(run, 'home');
const evidence = join(run, 'evidence');
const data = join(run, 'data');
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
  writeFileSync(
    join(run, 'bin', name),
    `#!/usr/bin/env bun\n${setup}\nawait import(${JSON.stringify(fixture)});\n`,
    { mode: 0o700 }
  );
}
for (const [name, code] of [['gh', 1], ['ps', 0]]) {
  writeFileSync(join(run, 'bin', String(name)), `#!/bin/sh\nexit ${code}\n`, { mode: 0o700 });
}

const scope = join(home, 'Library/Application Support/Claude/claude-code-sessions/synthetic/account');
function setSession(
  id: string,
  patch: { pid?: number; remoteActive?: boolean; status?: string; waitingFor?: string }
) {
  const statePath = join(evidence, 'native-sessions.json');
  const sessions: { id: string; pid: number }[] = JSON.parse(readFileSync(statePath, 'utf8'));
  Object.assign(sessions.find((session) => session.id === id)!, patch);
  writeFileSync(statePath, JSON.stringify(sessions));
}
const stopSession = (id: string) => setSession(id, { pid: 0, remoteActive: false });

function seed(title: string, text: string, state: 'running' | 'stopped' | 'remote', id = crypto.randomUUID()) {
  for (const [command, ...args] of [
    ['claude', '-p', '--session-id', id, '-n', title, '--permission-mode', 'auto', '--', text],
    ['script', '-q', '/dev/null', 'claude', '--desktop', '--resume', id],
  ]) {
    const result = spawnSync(command, args, { cwd: home, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  if (state === 'stopped') {
    stopSession(id);
  } else if (state === 'remote') {
    const path = join(scope, `local_${id}.json`);
    const record = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...record, remoteControlUserEnabled: true }));
  }
  return id;
}

const legacy = seed('neo-helper', 'Old lifecycle brief', 'running');
const oldId = crypto.randomUUID();
seed(`desktop-helper-000000000000-${oldId}`, 'Outdated brief', 'running', oldId);
const refusing = crypto.randomUUID();
seed(desktopHelperTitle(refusing), 'Refusing wake fixture', 'running', refusing);
const pinned = seed('desktop-wake', 'Old forwarding brief', 'remote');
const target = seed('Worker to open', 'Idle worker fixture', 'stopped');
writeFileSync(join(evidence, 'fault'), 'wake-recovery');
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(data, 'daemon.db') }),
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const socket = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`);
try {
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('RPC connection failed')), { once: true });
  });
  const ref = { adapter: 'claude-desktop', id: `local_${target}` };
  const rpc = <T>(name: string, work = ref) =>
    new Promise<T>((resolve, reject) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => reject(new Error(`${name} timed out`)), 180_000);
      const receive = (event: MessageEvent) => {
        const reply = JSON.parse(String(event.data));
        if (reply.requestId !== id && reply.id !== id) return;
        clearTimeout(timer);
        socket.removeEventListener('message', receive);
        console.log(name, JSON.stringify(reply.error ?? reply.data));
        if (reply.error) reject(new Error(JSON.stringify(reply.error)));
        else resolve(reply.data);
      };
      socket.addEventListener('message', receive);
      socket.send(JSON.stringify({
        id,
        type: 'REQ',
        method: 'operation.invoke',
        sessionId: 'global',
        version: '1.0.0',
        timestamp: new Date().toISOString(),
        data: {
          name,
          input: name === 'neo.open' ? {} : name === 'neo.session.follow' || name === 'neo.session.link'
            ? { session: work }
            : { ref: work, ...(name === 'work.send' ? { message: 'Continue' } : {}) },
        },
      }));
    });
  const before = await rpc<Result<WorkDetail>>('work.status');
  assert(before.ok && !before.value.remoteControl && !before.value.remoteLink, JSON.stringify(before));
  const unavailable = await rpc<{ ok: boolean; detail: string }>('neo.session.follow');
  assert.equal(unavailable.ok, false);
  assert.match(unavailable.detail, /Desktop does not run it yet/);
  const opened = await rpc<{ remoteControl: string; link: string | null }>('neo.session.follow');
  assert.equal(opened.remoteControl, 'on');
  assert.equal(opened.link, 'https://claude.ai/code/session_SyntheticNativeB1');
  const after = await rpc<Result<WorkDetail>>('work.status');
  assert(after.ok && after.value.remoteControl === 'on' && !after.value.remoteLink, JSON.stringify(after));

  const readEvents = (): { kind: string; id?: string; helper?: string; text?: string; target?: string }[] =>
    readFileSync(join(evidence, 'native-events.jsonl'), 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line));
  const events = readEvents();
  const replacements = events.filter(
    (event) => event.kind === 'prepare' && event.text === CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF
  );
  assert.equal(replacements.length, 1);
  assert.deepEqual(events.filter((event) => event.kind === 'wake-refused').map((event) => event.helper), [refusing]);
  assert.deepEqual(events.filter((event) => event.kind === 'native-send').map((event) => event.helper), [replacements[0].id]);
  assert.deepEqual(
    events.filter((event) => event.kind === 'relay' && event.text?.startsWith('Please turn on Remote Control'))
      .map((event) => event.helper),
    [replacements[0].id]
  );
  assert(!events.some((event) => event.kind === 'relay' && event.helper === pinned));
  console.log('Wake refusals: 1. Fresh helpers: 1. Confirmed forwards: 1. Remote Control: on.');
  const headless = seed('Worker resumed outside Desktop', 'Competing headless start', 'stopped');
  writeFileSync(join(evidence, 'fault'), 'wake-headless');
  const refused = await rpc<Result<{ delivered: boolean; state: string }>>('work.remoteControl', {
    ...ref,
    id: `local_${headless}`,
  });
  assert(!refused.ok && refused.detail.includes('running a turn outside Claude Desktop'));
  const helperRecord = JSON.parse(
    readFileSync(join(scope, `local_${replacements[0].id}.json`), 'utf8')
  );
  assert(!helperRecord.isArchived, 'A headless start must leave the healthy wake helper available');
  console.log('Competing headless starts: 1. Healthy helpers archived: 0.');

  const deps: ClaudeDesktopAdapterDeps = {
    sessionsDir: join(scope, '..', '..'),
    projectsDir: join(home, '.claude', 'projects'),
    machine: 'synthetic',
    processCap: 1,
    liveSessions: sharedLiveSessions(spawnProcess).fresh,
    spawn: spawnProcess,
    folderExists: existsSync,
    makeFolder: mkdirSync,
    homeDir: home,
    helperDir: join(home, 'claude-desktop-helper'),
    gitCheckout: async () => null,
    newId: () => crypto.randomUUID(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: Date.now,
  };
  const record = (id: string) =>
    JSON.parse(readFileSync(join(scope, `local_${id}.json`), 'utf8'));
  for (const id of [oldId, legacy, pinned, refusing]) assert.equal(record(id).isArchived, true);

  const lifecycle = seed('Worker to archive and reopen', 'Idle worker fixture', 'stopped');
  const lifecycleTarget = { sessionId: `local_${lifecycle}`, title: 'Worker to archive and reopen' };
  const replacementId = replacements[0].id!;
  const lifecycleEventsStart = readEvents().length;
  stopSession(replacementId);
  const archiveRef = { adapter: 'claude-desktop', id: lifecycleTarget.sessionId };
  writeFileSync(join(evidence, 'fault'), `delay-archive:${lifecycle}`);
  assert.deepEqual(await rpc('neo.session.archive', archiveRef), {
    ok: true, value: { archived: true },
  });
  const archived = await rpc<Result<WorkDetail>>('work.status', archiveRef);
  assert(archived.ok && archived.value.archived === true, JSON.stringify(archived));
  const imports = () =>
    readEvents().slice(lifecycleEventsStart).filter(({ kind }) => kind === 'import').map(({ id }) => id!);
  const [archiver, ...extra] = imports();
  assert.deepEqual(extra, [], 'One stopped helper needs exactly one new helper');
  stopSession(archiver);
  assert.deepEqual(await runClaudeHelperUnarchive(lifecycleTarget, deps), {
    ok: true, value: { unarchived: true },
  });
  assert.equal(record(lifecycle).isArchived, false);
  const lifecycleEvents = readEvents().slice(lifecycleEventsStart);
  assert.equal(imports().length, 2);
  const helperId = imports()[1];
  assert.equal(new Set([replacementId, archiver, helperId]).size, 3, 'A stopped helper is never opened again');
  for (const id of [replacementId, archiver]) assert.equal(record(id).isArchived, true);
  const actions = lifecycleEvents.filter((event) => event.kind === 'relay' &&
    (event.text?.startsWith(`Please archive the Claude Code session local_${lifecycle}`) ||
      event.text?.startsWith(`Please unarchive the Claude Code session local_${lifecycle}`)));
  assert.deepEqual(actions.map((event) => event.helper), [archiver, helperId]);
  console.log('Retired helpers: 6. Worker archived and reopened at the estimated cap, each by one new helper after the last one stopped.');

  const archiveOnDisk = () => writeFileSync(
    join(scope, `local_${lifecycle}.json`),
    JSON.stringify({ ...record(lifecycle), isArchived: true, archiveSetAtMs: Date.now() })
  );
  archiveOnDisk();
  const sentArchived = await rpc<Result<unknown>>('work.send', archiveRef);
  assert(!sentArchived.ok && sentArchived.detail.endsWith('is archived.'), JSON.stringify(sentArchived));
  assert.equal(record(lifecycle).isArchived, true, 'A send must not restore the session');
  writeFileSync(join(evidence, 'fault'), 'wake-recovery');
  const beforeOpen = readEvents().length;
  const openedArchived = await rpc<{ remoteControl: string; link: string | null }>('neo.session.follow', archiveRef);
  assert.equal(openedArchived.remoteControl, 'on');
  assert.match(openedArchived.link ?? '', /^https:\/\/claude\.ai\/code\/session_/);
  assert.equal(record(lifecycle).isArchived, false);
  assert.equal(readEvents().slice(beforeOpen).filter(({ kind, text }) =>
    kind === 'relay' && text?.startsWith('Please unarchive')).length, 1);
  console.log('Open on an archived worker: 1 restore, Remote Control on, link returned. Send: refused.');

  setSession(target, { remoteActive: false });
  const eventsBeforeQuitRequest = readEvents().length;
  const afterQuit = await rpc<Result<WorkDetail>>('work.status');
  assert(afterQuit.ok && afterQuit.value.remoteControl === 'on');
  assert.equal(afterQuit.value.remoteLink, undefined);
  const reopened = await rpc<{ remoteControl: string; link: string | null }>('neo.session.follow');
  assert.equal(reopened.remoteControl, 'on');
  assert.equal(reopened.link, 'https://claude.ai/code/session_SyntheticNativeB2');
  const afterDisconnect = readEvents().slice(eventsBeforeQuitRequest).filter(({ target: id }) => id === target);
  assert.deepEqual(afterDisconnect.map(({ kind }) => kind), ['rc-read', 'rc-request', 'rc-read']);
  assert.deepEqual(record(target).bridgeSessionIds, ['session_SyntheticNativeB1', 'session_SyntheticNativeB2']);
  console.log('Same-process disconnect: 2 fresh reads, 1 switch, old bridge retained, new bridge returned.');

  const asNeo = async (work: typeof ref) => {
    const { sessionId } = await rpc<{ sessionId: string }>('neo.open');
    app.db.getDatabase().prepare(
      `INSERT OR IGNORE INTO work_started_sessions (adapter, id, started_at, kind)
       VALUES ('claude-desktop', ?, 1, 'worker')`
    ).run(work.id);
    const outcome = await invokeOperation(app.sessionManager.getOperationRegistry(),
      'neo.session.archive', { ref: work }, { source: 'mcp', role: 'neo', sessionId });
    console.log('neo.session.archive as Neo', JSON.stringify(outcome));
    return (outcome.kind === 'completed' ? outcome.value : outcome) as Result<unknown>;
  };
  const beforeArchiveRefusal = readEvents().length;
  const archiveRefusal = await asNeo(ref);
  assert(!archiveRefusal.ok && archiveRefusal.reason === 'remote_control_on');
  const archiveEvents = readEvents().slice(beforeArchiveRefusal);
  console.log(`Archive of a session with Remote Control on: ${archiveEvents.length} helper events.`);
  assert.deepEqual(archiveEvents.filter(({ kind }) => kind !== 'agents-probe'), []);
  assert.equal(record(target).remoteControlUserEnabled, true);

  const released = seed('Released worker with Remote Control', 'Synthetic worker', 'running');
  const releasedRef = { ...ref, id: `local_${released}` };
  app.db.getDatabase().prepare(
    `INSERT INTO work_started_sessions (adapter, id, started_at, released_at, kind)
     VALUES ('claude-desktop', ?, 1, 2, 'worker')`
  ).run(releasedRef.id);
  const releasedPath = join(scope, `local_${released}.json`);
  writeFileSync(releasedPath, JSON.stringify({
    ...record(released),
    remoteControlUserEnabled: true,
    bridgeSessionIds: ['session_SyntheticReleased'],
  }));
  setSession(released, { remoteActive: true });
  const keptOn = await asNeo(releasedRef);
  assert.equal(record(released).remoteControlUserEnabled, true);
  setSession(released, { remoteActive: false });
  writeFileSync(releasedPath, JSON.stringify({ ...record(released), remoteControlUserEnabled: false }));
  const archivedReleased = await rpc<Result<unknown>>('neo.session.archive', releasedRef);
  console.log(JSON.stringify({ keptOn, archivedReleased }));
  assert(!keptOn.ok && keptOn.reason === 'remote_control_on');
  assert.deepEqual(archivedReleased, { ok: true, value: { archived: true } });
  assert.deepEqual(readEvents().filter(({ target }) => target === released).map(({ kind }) => kind),
    ['archive']);

  const pending = seed('Worker behind an approval', 'Pending Remote Control', 'running');
  const pendingRef = { ...ref, id: `local_${pending}` };
  const retiredWhileWaiting = seed('Worker archived during approval', 'Pending Remote Control', 'running');
  const retiredRef = { ...ref, id: `local_${retiredWhileWaiting}` };
  const busyWhileWaiting = seed('Worker outside Desktop during approval', 'Pending Remote Control', 'running');
  const busyRef = { ...ref, id: `local_${busyWhileWaiting}` };
  const sessions: { id: string; pid: number }[] = JSON.parse(
    readFileSync(join(evidence, 'native-sessions.json'), 'utf8')
  );
  const busyRegistration = join(home, '.claude', 'sessions',
    `${sessions.find(({ id }) => id === busyWhileWaiting)!.pid}.json`);
  const desktopRegistration = readFileSync(busyRegistration, 'utf8');
  const { sessionId: neo } = await rpc<{ sessionId: string }>('neo.open');
  assert(neo);
  const cards = new NeoAskTodoRepository(app.db.getDatabase());
  cards.openMatter({
    id: 'approval-replay-card', sessionId: neo, projectId: null, originMessageId: null,
    title: 'Follow the busy worker', request: 'Keep following while the worker changes owners',
    createdAt: Date.now(),
  });
  cards.askQuestion('approval-replay-question', 'approval-replay-card', {
    kind: 'reply', text: 'Keep this card open',
    sourceSession: { ...busyRef, name: 'Busy worker', label: 'Busy worker', provider: 'Claude', link: null },
  }, Date.now());
  writeFileSync(join(evidence, 'fault'), 'count-approval-probes');
  setSession(helperId, { status: 'waiting', waitingFor: 'archive_session approval' });
  const archiveBlocked = await rpc<Result<unknown>>('neo.session.archive', pendingRef);
  assert(!archiveBlocked.ok && archiveBlocked.detail.includes('archive_session approval'));
  await Bun.sleep(2_250);
  const beforeIdleWait = readEvents().length;
  await Bun.sleep(4_250);
  assert.equal(
    readEvents().slice(beforeIdleWait).filter(({ kind }) => kind === 'agents-probe').length,
    0,
    'Archive-only approval must not keep polling Claude'
  );
  writeFileSync(join(evidence, 'fault'), '');
  const beforeApproval = readEvents().length;
  const blocked = await rpc<Result<unknown>>('work.remoteControl', pendingRef);
  assert(!blocked.ok && blocked.reason === 'not_delivered' &&
    blocked.detail.includes('archive_session approval'), JSON.stringify(blocked));
  const followBlocked = await rpc<{ ok: boolean; detail: string }>('neo.session.follow', pendingRef);
  assert.equal(followBlocked.ok, false);
  assert.match(followBlocked.detail, /archive_session approval/);
  archiveOnDisk();
  const unrestored = await rpc<{ ok: boolean; detail: string }>('neo.session.follow', archiveRef);
  assert.equal(unrestored.ok, false);
  assert.match(unrestored.detail, /^This session is archived and could not be restored\. .*archive_session approval/);
  const retiredBlocked = await rpc<Result<unknown>>('work.remoteControl', retiredRef);
  assert(!retiredBlocked.ok && retiredBlocked.detail.includes('archive_session approval'));
  const busyBlocked = await rpc<Result<unknown>>('work.remoteControl', busyRef);
  assert(!busyBlocked.ok && busyBlocked.detail.includes('archive_session approval'));
  await Bun.sleep(2_250);
  assert.equal(readEvents().length, beforeApproval, 'No helper requests while approval is pending');
  const notices = app.db.getJobQueueRepo().listActiveByPayload(
    'neo_notes',
    { 'to.sessionId': neo, 'neoAttention.subject.type': 'desktop-helper' },
    ['pending', 'processing', 'completed']
  );
  assert.equal(notices.length, 1);
  assert.match(JSON.stringify(notices[0]?.payload), /Blocked.*archive_session approval/);
  await new Promise<void>((resolve, reject) => {
    const pendingIds = new Set([pendingRef.id, retiredRef.id, busyRef.id]);
    const receive = (event: MessageEvent) => {
      const frame = JSON.parse(String(event.data));
      if (frame.method !== 'neo.session.link.changed' ||
        !pendingIds.delete(frame.data?.id) || pendingIds.size) return;
      clearTimeout(timer);
      socket.removeEventListener('message', receive);
      resolve();
    };
    const timer = setTimeout(() => {
      socket.removeEventListener('message', receive);
      reject(new Error('The pending request did not publish its recovered link state'));
    }, 25_000);
    socket.addEventListener('message', receive);
    writeFileSync(join(scope, `local_${retiredWhileWaiting}.json`), JSON.stringify({
      ...record(retiredWhileWaiting), isArchived: true,
    }));
    writeFileSync(busyRegistration, JSON.stringify({
      ...JSON.parse(desktopRegistration), entrypoint: 'sdk-cli',
    }));
    setSession(helperId, { status: 'idle', waitingFor: '' });
  });
  const recovered = await rpc<Result<WorkDetail>>('work.status', pendingRef);
  assert(recovered.ok && recovered.value.remoteControl === 'on', JSON.stringify(recovered));
  assert.equal(readEvents().slice(beforeApproval).filter(
    (event) => event.kind === 'rc-request' && event.target === pending
  ).length, 1);
  const failedRecovery = await rpc<{ remoteControl: string; remoteControlDetail: string; link: string | null }>(
    'neo.session.link', retiredRef
  );
  assert.equal(failedRecovery.remoteControl, 'refused');
  assert.match(failedRecovery.remoteControlDetail, /is archived/);
  assert.equal(failedRecovery.link, null);
  const busyRecovery = await rpc<{ remoteControl: string; remoteControlDetail: string; link: string | null }>(
    'neo.session.link', busyRef
  );
  assert.equal(busyRecovery.remoteControl, 'connecting', JSON.stringify(busyRecovery));
  assert.match(busyRecovery.remoteControlDetail, /running a turn outside Claude Desktop/);
  const retried = new Promise<void>((resolve, reject) => {
    const receive = (event: MessageEvent) => {
      const frame = JSON.parse(String(event.data));
      if (frame.method !== 'neo.session.link.changed' || frame.data?.id !== busyRef.id) return;
      clearTimeout(timer);
      socket.removeEventListener('message', receive);
      resolve();
    };
    const timer = setTimeout(() => {
      socket.removeEventListener('message', receive);
      reject(new Error('The linked worker did not retry after the outside turn'));
    }, 75_000);
    socket.addEventListener('message', receive);
  });
  writeFileSync(busyRegistration, desktopRegistration);
  await retried;
  const retriedStatus = await rpc<Result<WorkDetail>>('work.status', busyRef);
  assert(retriedStatus.ok && retriedStatus.value.remoteControl === 'on', JSON.stringify(retriedStatus));
  const busyEnables = readEvents().filter(({ kind, target }) => kind === 'rc-request' && target === busyWhileWaiting).length;
  assert.equal(busyEnables, 1);
  console.log(JSON.stringify({ replayBlocker: 'outside-turn', linkRetry: 'on', busyEnables }));
  console.log('Archive-only approval probes: 0. A worker archived while waiting published its new refusal reason.');
  console.log('Blocked notices: 1. Queued enable requests during approval: 0. Native enables after idle: 1. Link change event and work.status confirm Remote Control on.');

  const helperRecordPath = join(scope, `local_${helperId}.json`);
  const unpinned = readFileSync(helperRecordPath, 'utf8');
  writeFileSync(helperRecordPath, JSON.stringify({ ...JSON.parse(unpinned), remoteControlUserEnabled: true }));
  writeFileSync(join(evidence, 'fault'), 'fail-helper-prepare');
  const beforeLockout = readEvents().length;
  for (const title of ['Archived while no helper opens', 'Archived while the open cools down']) {
    const released = seed(title, 'Released worker', 'stopped');
    assert.deepEqual(await rpc('neo.session.archive', { ...ref, id: `local_${released}` }), {
      ok: true, value: { archived: true },
    });
  }
  const lockout = readEvents().slice(beforeLockout);
  assert.equal(lockout.filter(({ kind }) => kind === 'prepare-refused').length, 1);
  assert.deepEqual(
    lockout.filter((event) => event.kind === 'relay' && event.text?.startsWith('Please archive'))
      .map((event) => event.helper),
    [helperId, helperId]
  );
  writeFileSync(helperRecordPath, unpinned);
  console.log('Workers archived through a live helper with Remote Control on: 2. New helpers tried: 1.');

  const shuttingDown = seed('Worker replaying during shutdown', 'Pending Remote Control', 'running');
  const shutdownRef = { ...ref, id: `local_${shuttingDown}` };
  writeFileSync(join(evidence, 'fault'), `hold-rc-read:${shuttingDown}`);
  setSession(helperId, { status: 'waiting', waitingFor: 'archive_session approval' });
  const shutdownBlocked = await rpc<Result<unknown>>('work.remoteControl', shutdownRef);
  assert(!shutdownBlocked.ok && shutdownBlocked.detail.includes('archive_session approval'));
  setSession(helperId, { status: 'idle', waitingFor: '' });
  const replayDeadline = Date.now() + 15_000;
  while (!readEvents().some(({ kind }) => kind === 'rc-read-held') && Date.now() < replayDeadline)
    await Bun.sleep(50);
  assert(readEvents().some(({ kind }) => kind === 'rc-read-held'), 'Replay never reached Desktop');
  const shutdownStarted = Date.now();
  await app.cleanup();
  const shutdownMs = Date.now() - shutdownStarted;
  assert(shutdownMs < 6_000, `Shutdown waited ${shutdownMs} ms for a blocked replay`);
  assert.equal(readEvents().filter(
    ({ kind, target }) => kind === 'rc-request' && target === shuttingDown
  ).length, 0);
  console.log(JSON.stringify({ shutdownMs, enablesDuringShutdown: 0 }));
} finally {
  socket.close();
  await app.cleanup();
}
