import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { desktopHelperTitle } from '../../../packages/daemon/src/lib/drivers/claude-remote-control.ts';
import type { Result, WorkDetail } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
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
  patch: { pid?: number; remoteActive?: boolean; status?: string; waitingFor?: string; background?: boolean }
) {
  const statePath = join(evidence, 'native-sessions.json');
  const sessions: { id: string; pid: number }[] = JSON.parse(readFileSync(statePath, 'utf8'));
  Object.assign(sessions.find((session) => session.id === id)!, patch);
  writeFileSync(statePath, JSON.stringify(sessions));
}
const stopSession = (id: string) => setSession(id, { pid: 0, remoteActive: false });

function seed(title: string, text: string, state: 'running' | 'stopped' | 'remote', id = crypto.randomUUID(), cwd = home) {
  for (const [command, ...args] of [
    ['claude', '-p', '--session-id', id, '-n', title, '--permission-mode', 'auto', '--', text],
    ['script', '-q', '/dev/null', 'claude', '--desktop', '--resume', id],
  ]) {
    const result = spawnSync(command, args, { cwd, encoding: 'utf8' });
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
seed(desktopHelperTitle(refusing), 'Existing helper', 'running', refusing);
const pinned = seed('desktop-wake', 'Old forwarding brief', 'remote');
const target = seed('Worker to open', 'Idle worker fixture', 'stopped');
writeFileSync(join(evidence, 'fault'), 'unified-refuse');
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
  const readEvents = (): { kind: string; id?: string; helper?: string; text?: string; target?: string }[] =>
    readFileSync(join(evidence, 'native-events.jsonl'), 'utf8').split('\n').slice(0, -1)
      .map((line) => JSON.parse(line));
  const background = await rpc<{ remoteControl: string; link: string | null }>('neo.session.follow');
  assert.equal(background.remoteControl, 'on');
  assert.equal(background.link, 'https://claude.ai/code/session_SyntheticBackground');
  const startEvents = readEvents();
  assert.deepEqual(startEvents.filter((event) => event.kind === 'background').map((event) => event.id), [target]);
  assert(!startEvents.some((event) => ['relay', 'native-send', 'wake-refused'].includes(event.kind)));
  console.log('Stopped worker: started in the background with Remote Control, link returned. Helper requests: 0.');

  const runAs = (id: string, pid: number, entrypoint: string, status = 'idle') => {
    setSession(id, { pid, status, background: false, remoteActive: false });
    writeFileSync(join(home, '.claude/sessions', `${pid}.json`), JSON.stringify({
      sessionId: id, pid, procStart: 1, entrypoint, version: '2.1.302',
      peerProtocol: 1, peerFeatures: ['notify_idle'], messagingSocketPath: join(run, `${pid}.sock`),
    }));
  };
  runAs(target, 9900, 'claude-desktop');
  writeFileSync(join(evidence, 'fault'), 'wake-recovery');
  const opened = await rpc<Result<unknown>>('neo.session.follow');
  assert(!opened.ok && opened.detail.includes('without a verified link'), JSON.stringify(opened));
  const switch1 = await rpc<Result<{ state: string; url: string }>>('work.remoteControl');
  assert(switch1.ok && switch1.value.state === 'on', JSON.stringify(switch1));
  assert.equal(switch1.value.url, 'https://claude.ai/code/session_SyntheticNativeB1');
  const after = await rpc<Result<WorkDetail>>('work.status');
  assert(after.ok && after.value.remoteControl === 'on' && !after.value.remoteLink, JSON.stringify(after));

  const events = readEvents();
  const replacements = events.filter(
    (event) => event.kind === 'prepare' && event.text === CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF
  );
  assert.equal(replacements.length, 0);
  assert.deepEqual(
    events.filter((event) => event.kind === 'relay' && event.text?.startsWith('Please turn on Remote Control'))
      .map((event) => event.helper),
    [refusing]
  );
  assert(!events.some((event) => event.kind === 'relay' && event.helper === pinned));
  console.log('Desktop worker with Remote Control off: 1 switch through the existing helper. Fresh helpers: 0.');
  const headless = seed('Worker resumed outside Desktop', 'Competing headless start', 'stopped');
  runAs(headless, 9901, 'sdk-cli', 'busy');
  const refused = await rpc<Result<{ delivered: boolean; state: string }>>('work.remoteControl', {
    ...ref,
    id: `local_${headless}`,
  });
  assert(!refused.ok && refused.detail.includes('running a turn outside Claude Desktop'));
  app.db.updateGlobalSettings({ language: 'zh-Hans' });
  const outside = await rpc<Result<unknown>>('neo.session.follow', { ...ref, id: `local_${headless}` });
  assert(!outside.ok && outside.detail.includes('本轮结束'), JSON.stringify(outside));
  app.db.updateGlobalSettings({ language: 'en' });
  const helperRecord = JSON.parse(
    readFileSync(join(scope, `local_${refusing}.json`), 'utf8')
  );
  assert(!helperRecord.isArchived, 'A headless start must leave the healthy wake helper available');
  console.log('Competing headless starts: 1. Healthy helpers archived: 0.');

  const record = (id: string) =>
    JSON.parse(readFileSync(join(scope, `local_${id}.json`), 'utf8'));
  for (const id of [oldId, legacy, pinned, refusing]) assert(!record(id).isArchived);

  const lifecycle = seed('Worker to archive and reopen', 'Idle worker fixture', 'stopped');
  const helperId = refusing;
  const helperPid = JSON.parse(readFileSync(join(evidence, 'native-sessions.json'), 'utf8')).find((session: {id: string}) => session.id === helperId).pid;
  const archiveRef = { adapter: 'claude-desktop', id: `local_${lifecycle}` };
  const start = readEvents().length;
  stopSession(helperId);
  const archiveUnavailable = await rpc<Result<unknown>>('neo.session.archive', archiveRef);
  assert(!archiveUnavailable.ok && archiveUnavailable.reason === 'not_delivered', JSON.stringify(archiveUnavailable));
  assert(!record(lifecycle).isArchived);
  const instruction = 'Open the HyperNeo starter in Claude Desktop and send it one word, then tap Open again.';
  assert.equal(archiveUnavailable.detail, instruction);
  const madeStarters = readEvents().slice(start).filter(event => event.kind === 'prepare').map(event => event.id!);
  assert.equal(madeStarters.length, 1);
  assert.equal(record(madeStarters[0]!).title, `desktop-starter-${madeStarters[0]}`);
  stopSession(madeStarters[0]!);
  const started = Date.now();
  const openedStopped = await rpc<{ remoteControl: string; link: string | null }>('neo.session.follow', archiveRef);
  assert(Date.now() - started < 10000, 'Open of a stopped worker must not wait for a helper');
  assert.equal(openedStopped.remoteControl, 'on');
  assert.equal(openedStopped.link, 'https://claude.ai/code/session_SyntheticBackground');
  const attempts = readEvents().slice(start);
  assert.deepEqual(attempts.filter(event => event.kind === 'prepare').map(event => event.id), madeStarters);
  assert.deepEqual(attempts.filter(event => event.kind === 'background').map(event => event.id), [lifecycle]);
  assert(!attempts.some(event => event.kind === 'relay'));
  console.log('Stopped helper, no starter: archive refuses with the instruction, Open starts the worker in the background. New helpers: 0. Relays: 0.');
  setSession(helperId, { pid: helperPid, status: 'idle' });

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
  const reopened = await rpc<Result<unknown>>('neo.session.follow');
  assert(!reopened.ok && reopened.detail.includes('without a verified link'), JSON.stringify(reopened));
  const switch2 = await rpc<Result<{ state: string; url: string }>>('work.remoteControl');
  assert(switch2.ok && switch2.value.state === 'on', JSON.stringify(switch2));
  assert.equal(switch2.value.url, 'https://claude.ai/code/session_SyntheticNativeB2');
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
  const starterFolder = join(data, 'claude-desktop-starter');
  mkdirSync(starterFolder, { recursive: true });
  const starterId = crypto.randomUUID();
  seed(`desktop-starter-${starterId}`, 'Existing starter', 'running', starterId, starterFolder);
  const beforeReopen = readEvents().length;
  stopSession(helperId);
  const trigger = join(starterFolder, 'start-request');
  const wakes: string[] = [];
  let fired = '';
  const desktopHook = setInterval(() => {
    const request = existsSync(trigger) ? readFileSync(trigger, 'utf8') : '';
    if (!request || request === fired) return;
    fired = request;
    const hook = JSON.parse(readFileSync(join(starterFolder, '.claude/settings.local.json'), 'utf8')).hooks.FileChanged[0].hooks[0];
    if (hook.tool !== 'send_message') return;
    wakes.push(hook.input.session_id);
    if (hook.input.session_id === `local_${helperId}`) {
      setSession(helperId, { pid: helperPid, status: 'busy' });
      setTimeout(() => setSession(helperId, { status: 'idle' }), 3000);
    }
  }, 100);
  const archivedReleased = await rpc<Result<unknown>>('neo.session.archive', releasedRef)
    .finally(() => clearInterval(desktopHook));
  assert.deepEqual(wakes, [`local_${helperId}`]);
  stopSession(starterId);
  console.log(JSON.stringify({ keptOn, archivedReleased }));
  assert(!keptOn.ok && keptOn.reason === 'remote_control_on');
  assert(archivedReleased.ok, JSON.stringify(archivedReleased));
  assert(record(released).isArchived);
  const reopenedEvents = readEvents().slice(beforeReopen);
  assert(!reopenedEvents.some(event => event.kind === 'prepare' || event.kind === 'import'));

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
  assert.match(followBlocked.detail, /without a verified link/);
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
  setSession(busyWhileWaiting, { pid: process.pid });
  writeFileSync(join(home, '.claude/sessions', process.pid + '.json'), JSON.stringify({
    ...JSON.parse(desktopRegistration), pid: process.pid, bridgeSessionId: 'session_SyntheticRetry',
    procStart: execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(process.pid)], {
      encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC' },
    }).trim(),
  }));
  await retried;
  const retriedStatus = await rpc<Result<WorkDetail>>('work.status', busyRef);
  assert(retriedStatus.ok && retriedStatus.value.remoteControl === 'on', JSON.stringify(retriedStatus));
  const busyEnables = readEvents().filter(({ kind, target }) => kind === 'rc-request' && target === busyWhileWaiting).length;
  assert.equal(busyEnables, 0);
  console.log(JSON.stringify({ replayBlocker: 'outside-turn', linkRetry: 'on', busyEnables }));
  console.log('Archive-only approval probes: 0. A worker archived while waiting published its new refusal reason.');
  console.log('Blocked notices: 1. Queued enable requests during approval: 0. Native enables after idle: 1. Link change event and work.status confirm Remote Control on.');

  const heldWorker = seed('Worker needing archive approval', 'Synthetic worker', 'stopped');
  const heldRef = { ...ref, id: `local_${heldWorker}` };
  app.db.getDatabase().prepare(
    `INSERT INTO work_started_sessions (adapter, id, started_at, released_at, kind)
     VALUES ('claude-desktop', ?, 1, 2, 'worker')`
  ).run(heldRef.id);
  const rulesPath = join(home, '.claude', 'settings.json');
  assert(!existsSync(rulesPath));
  writeFileSync(rulesPath, JSON.stringify({ permissions: { ask: ['mcp__ccd_session_mgmt__archive_session'] } }));
  const held = await invokeOperation(app.sessionManager.getOperationRegistry(),
    'neo.session.archive', { ref: heldRef }, { source: 'internal', role: 'neo', principal: 'neo.todo.release' });
  assert(held.kind === 'completed', JSON.stringify(held));
  assert.match(JSON.stringify(held.value), /ask rule for mcp__ccd_session_mgmt__archive_session/);
  assert(!record(heldWorker).isArchived);
  writeFileSync(rulesPath, '{}');
  console.log('Automatic archive requiring approval: worker open, no additional archive relay.');
  assert.deepEqual(readEvents().filter(event => event.kind === 'relay' && event.text?.startsWith('Please archive')).map(event => event.helper), [helperId]);

  const logins = [
    { accountUuid: 'synthetic-account-first', organizationUuid: 'synthetic-organization-first' },
    { accountUuid: 'synthetic', organizationUuid: 'account' },
  ];
  const signIn = (login: object) =>
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ oauthAccount: login }));
  const transcripts = join(home, '.claude/projects');
  const ownedBy = (id: string, login: object) => {
    const file = readdirSync(transcripts, { recursive: true }).map(String).find((path) => path.endsWith(`${id}.jsonl`))!;
    appendFileSync(join(transcripts, file), `${JSON.stringify({ type: 'session-owner', sessionId: id, ...login })}\n`);
  };
  for (const id of [helperId, oldId, legacy, pinned]) ownedBy(id, logins[0]!);
  signIn(logins[1]!);
  const beforeSwitch = readEvents().length;
  for (const name of ['first', 'second']) {
    const worker = seed(`Worker archived ${name} after a login switch`, 'Synthetic worker', 'stopped');
    const archived = await rpc<Result<unknown>>('neo.session.archive', { ...ref, id: `local_${worker}` });
    assert(archived.ok && record(worker).isArchived, JSON.stringify(archived));
  }
  const switched = readEvents().slice(beforeSwitch);
  const fresh = switched.filter(({ kind, text }) => kind === 'prepare' && text === CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF);
  assert.equal(fresh.length, 1);
  const archivers = switched.filter(({ kind, text }) => kind === 'relay' && text?.startsWith('Please archive'));
  assert.deepEqual(archivers.map(({ helper }) => helper), [fresh[0]!.id, fresh[0]!.id]);
  console.log('Login switch: 1 new helper, 2 workers archived through it, 0 requests to the old helper.');
  ownedBy(fresh[0]!.id!, logins[1]!);
  signIn(logins[0]!);
  const foreign = seed('Worker saved under another login', 'Synthetic worker', 'stopped');
  const beforeForeign = readEvents().length;
  const foreignArchive = await rpc<Result<unknown>>('neo.session.archive', { ...ref, id: `local_${foreign}` });
  assert(!foreignArchive.ok && foreignArchive.reason === 'unsupported', JSON.stringify(foreignArchive));
  assert(!record(foreign).isArchived);
  assert.equal(readEvents().slice(beforeForeign).filter(({ text }) => text?.startsWith('Please archive')).length, 0);
  console.log('Session saved under another login: refused at once, 0 requests to any helper.');
  stopSession(pinned);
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
