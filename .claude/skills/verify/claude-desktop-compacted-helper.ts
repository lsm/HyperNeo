import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { desktopHelperTitle } from '../../../packages/daemon/src/lib/drivers/claude-remote-control.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF } from '../../../packages/prompts/src/mod.ts';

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
  writeFileSync(
    join(run, 'bin', name),
    `#!/usr/bin/env bun\n${setup}\nawait import(${JSON.stringify(fixture)});\n`,
    { mode: 0o700 }
  );
}
writeFileSync(join(run, 'bin/ps'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

const scope = join(
  home,
  'Library/Application Support/Claude/claude-code-sessions/synthetic/account'
);
const bridge = 'session_SyntheticExistingLink';
const statePath = join(evidence, 'native-sessions.json');
const faultPath = join(evidence, 'fault');
function stop(id: string) {
  const sessions: { id: string; pid: number }[] = JSON.parse(readFileSync(statePath, 'utf8'));
  const entry = sessions.find((entry) => entry.id === id)!;
  const previousPid = entry.pid;
  entry.pid = 0;
  writeFileSync(statePath, JSON.stringify(sessions));
  return previousPid;
}

function seed(id: string, title: string, state: 'helper' | 'linked' | 'auto-linked' | 'stopped') {
  const text = state === 'helper' ? CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF : 'Synthetic worker';
  for (const [command, ...args] of [
    ['claude', '-p', '--session-id', id, '-n', title, '--permission-mode', 'auto', '--', text],
    ['script', '-q', '/dev/null', 'claude', '--desktop', '--resume', id],
  ]) {
    const result = spawnSync(command, args, { cwd: home, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  if (state === 'stopped') stop(id);
  if (state === 'linked' || state === 'auto-linked') {
    const path = join(scope, `local_${id}.json`);
    const record = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(
      path,
      JSON.stringify({
        ...record,
        lastActivityAt: 1,
        ...(state === 'linked' ? { remoteControlUserEnabled: true } : {}),
        bridgeSessionIds: [bridge],
      })
    );
  }
  return id;
}

const helper = crypto.randomUUID();
seed(helper, desktopHelperTitle(helper), 'helper');
appendFileSync(
  join(home, '.claude/projects', home.replace(/[/.]/g, '-'), `${helper}.jsonl`),
  `${JSON.stringify({ type: 'user', isCompactSummary: true, message: { content: 'Archive only.' } })}\n`
);
const running = seed(crypto.randomUUID(), 'Running linked worker', 'linked');
const released = seed(crypto.randomUUID(), 'Released worker', 'auto-linked');
const stopped = seed(crypto.randomUUID(), 'Stopped worker', 'stopped');
const next = seed(crypto.randomUUID(), 'Another stopped worker', 'stopped');
const cap = Math.max(6, Math.floor(totalmem() / 3 / 1024 ** 3));
const fillers = Array.from({ length: cap - 3 }, (_, index) =>
  seed(crypto.randomUUID(), `Other session ${index}`, 'linked')
);

const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(data, 'daemon.db') }),
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const socket = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`);
try {
  app.db
    .getDatabase()
    .prepare(`INSERT INTO work_started_sessions (adapter, id, started_at, released_at, kind)
    VALUES ('claude-desktop', ?, 1, 2, 'worker')`)
    .run(`local_${released}`);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('RPC connection failed')), {
      once: true,
    });
  });
  const follow = (target: string) =>
    new Promise<{ ok?: false; reason?: string; remoteControl?: string; link?: string; detail?: string; retryRef?: unknown }>((resolve, reject) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => reject(new Error('Follow timed out')), 90_000);
      const receive = (event: MessageEvent) => {
        const reply = JSON.parse(String(event.data));
        if (reply.requestId !== id && reply.id !== id) return;
        socket.removeEventListener('message', receive);
        clearTimeout(timer);
        if (reply.error) reject(new Error(JSON.stringify(reply.error)));
        else resolve(reply.data);
      };
      socket.addEventListener('message', receive);
      socket.send(
        JSON.stringify({
          id,
          type: 'REQ',
          method: 'operation.invoke',
          sessionId: 'global',
          version: '1.0.0',
          timestamp: new Date().toISOString(),
          data: {
            name: 'neo.session.follow',
            input: { session: { adapter: 'claude-desktop', id: `local_${target}` } },
          },
        })
      );
    });

  writeFileSync(faultPath, 'rc-auto-mode-denied');
  const denied = await follow(running);
  console.log(JSON.stringify({ denied }));
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, 'session_unavailable');
  assert(!denied.link);
  assert.equal(denied.retryRef, undefined);
  assert.equal(
    denied.detail,
    "Claude's auto mode denied the request to turn on Remote Control. You can allow set_remote_control in Claude's permission settings or turn Remote Control on in Claude Desktop."
  );
  writeFileSync(faultPath, 'wake-compacted');
  const full = await follow(stopped);
  assert.equal(full.ok, false);
  assert.match(full.detail ?? '', /no free slot/);
  stop(released);
  const opened = await follow(stopped);
  const slotWorkerPid = stop(fillers[0]);
  const lastSlot = await follow(next);
  stop(fillers[1]);
  const slotWorker = fillers[0];
  const desktop: { id: string; pid: number }[] = JSON.parse(readFileSync(statePath, 'utf8'));
  desktop.find(({ id }) => id === slotWorker)!.pid = slotWorkerPid;
  writeFileSync(statePath, JSON.stringify(desktop));
  const helperPath = join(scope, `local_${helper}.json`);
  writeFileSync(helperPath, JSON.stringify({
    ...JSON.parse(readFileSync(helperPath, 'utf8')),
    remoteControlUserEnabled: true,
  }));
  app.db.getDatabase().prepare(
    `INSERT INTO work_started_sessions (adapter, id, started_at, released_at, kind)
     VALUES ('claude-desktop', ?, 1, 2, 'worker')`
  ).run(`local_${slotWorker}`);
  appendFileSync(
    join(home, '.claude/projects', home.replace(/[/.]/g, '-'), `${slotWorker}.jsonl`),
    `${JSON.stringify({
      type: 'user', timestamp: new Date().toISOString(),
      message: {
        content: `<system-reminder>Native Desktop context</system-reminder>\n<cross-session-message from="local_${helper}">\nSynthetic wake.\n</cross-session-message>`,
      },
    })}\n`
  );
  const humanWorker = fillers[2];
  app.db.getDatabase().prepare(
    `INSERT INTO work_started_sessions (adapter, id, started_at, released_at, kind)
     VALUES ('claude-desktop', ?, 1, 2, 'worker')`
  ).run(`local_${humanWorker}`);
  const humanRecordPath = join(scope, `local_${humanWorker}.json`);
  writeFileSync(humanRecordPath, JSON.stringify({
    ...JSON.parse(readFileSync(humanRecordPath, 'utf8')),
    lastActivityAt: 0,
  }));
  appendFileSync(
    join(home, '.claude/projects', home.replace(/[/.]/g, '-'), `${humanWorker}.jsonl`),
    `${JSON.stringify({
      type: 'user', timestamp: new Date().toISOString(), turnOrigin: 'human',
      origin: { kind: 'human' }, message: { content: 'Keep this conversation.' },
    })}\n`
  );
  const waiting = seed(crypto.randomUUID(), 'Waiting for a Desktop slot', 'stopped');
  const eventPath = join(evidence, 'native-events.jsonl');
  const beforeRefusal = readFileSync(eventPath, 'utf8').length;
  const onlyKeptOn = await follow(waiting);
  console.log(JSON.stringify({ onlyKeptOn }));
  assert(!onlyKeptOn.link);
  assert.match(onlyKeptOn.detail ?? '', /Finished workers with Remote Control on, which only you can close: Other session 0\./);
  assert.equal(readFileSync(eventPath, 'utf8').slice(beforeRefusal).includes('"relay"'), false);
  const slotPath = join(scope, `local_${slotWorker}.json`);
  const keptOnRecord = JSON.parse(readFileSync(slotPath, 'utf8'));
  assert.equal(keptOnRecord.remoteControlUserEnabled, true);
  assert.notEqual(keptOnRecord.isArchived, true);
  delete keptOnRecord.remoteControlUserEnabled;
  writeFileSync(slotPath, JSON.stringify(keptOnRecord));
  const beforeFollow = readFileSync(eventPath, 'utf8').length;
  writeFileSync(faultPath, 'wake-compacted');
  const atCapacity = await follow(waiting);
  const capacityEvents: { kind: string }[] = readFileSync(eventPath, 'utf8')
    .slice(beforeFollow).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const replacementAttempts = capacityEvents.filter(({ kind }) => kind === 'prepare').length;
  console.log(JSON.stringify({ atCapacity, replacementAttempts }));
  assert.equal(replacementAttempts, 0, 'Follow started a replacement while the live helper could free a slot');
  assert.equal(atCapacity.ok, false);
  assert.match(atCapacity.detail ?? '', /no free slot/);
  assert.notEqual(JSON.parse(readFileSync(slotPath, 'utf8')).isArchived, true);
  const humanRecord = JSON.parse(readFileSync(humanRecordPath, 'utf8'));
  assert.notEqual(humanRecord.isArchived, true);
  assert.equal(humanRecord.remoteControlUserEnabled, true);
  assert.equal(JSON.parse(readFileSync(helperPath, 'utf8')).remoteControlUserEnabled, true);
  console.log('Blocked Follow at capacity: 1. Released linked worker archived: 0. Helper link kept: 1.');
  stop(waiting);
  const helperRecord = JSON.parse(readFileSync(helperPath, 'utf8'));
  delete helperRecord.remoteControlUserEnabled;
  writeFileSync(helperPath, JSON.stringify(helperRecord));
  writeFileSync(faultPath, 'compacted-replacement-stopped');
  const replacementStopped = await follow(running);
  writeFileSync(faultPath, 'compacted-split-reply');
  const checked = await follow(running);
  console.log(JSON.stringify({ cap, opened, lastSlot, replacementStopped, checked }));
  assert.equal(opened.link, 'https://claude.ai/code/session_SyntheticNativeB1');
  assert.equal(lastSlot.link, 'https://claude.ai/code/session_SyntheticNativeB1');
  assert.equal(replacementStopped.link, `https://claude.ai/code/${bridge}`);
  assert.equal(checked.link, `https://claude.ai/code/${bridge}`);
  const events: { kind: string; helper?: string; target?: string; text?: string; id?: string }[] = readFileSync(
    join(evidence, 'native-events.jsonl'),
    'utf8'
  )
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    events.filter(({ kind }) => kind === 'archive').map(({ target }) => target),
    []
  );
  assert.deepEqual(
    events.filter(({ kind }) => kind === 'rebriefed').map((event) => event.helper),
    [helper, helper, helper, helper, helper]
  );
  assert.equal(
    events.filter(
      ({ kind, text }) => kind === 'relay' && text === CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF
    ).length,
    5
  );
  assert.deepEqual(
    events.filter(({ kind, target }) => kind === 'rc-request' && target === running).map(({ target }) => target),
    [running]
  );
  assert.deepEqual(
    events
      .filter(({ kind, target }) => kind === 'rc-read' && target === running)
      .map(({ target }) => target),
    [running, running, running]
  );
  writeFileSync(helperPath, JSON.stringify({ ...JSON.parse(readFileSync(helperPath, 'utf8')), remoteControlUserEnabled: true }));
  stop(helper);
  writeFileSync(faultPath, 'start-on-reopen');
  const reopened = await follow(running);
  assert.equal(reopened.link, `https://claude.ai/code/${bridge}`);
  const resumedEvents = readFileSync(eventPath, 'utf8').trim().split('\n').slice(events.length)
    .map(line => JSON.parse(line));
  assert.deepEqual(resumedEvents.filter(event => event.kind === 'import').map(event => event.id), [helper]);
  assert.deepEqual(resumedEvents.filter(event => event.kind === 'rebriefed' || event.kind === 'rc-read')
    .map(event => [event.kind, event.helper ?? event.target]), [['rebriefed', helper], ['rc-read', running]]);
  console.log('Reopened saved helper: 1. Completed briefs before the native read: 1.');
  writeFileSync(helperPath, JSON.stringify({ ...JSON.parse(readFileSync(helperPath, 'utf8')), remoteControlUserEnabled: true }));
  const sessions = JSON.parse(readFileSync(statePath, 'utf8')) as { id: string; status: string; waitingFor?: string }[];
  Object.assign(sessions.find(session => session.id === helper)!, {status:'waiting', waitingFor:'get_session approval'});
  writeFileSync(statePath, JSON.stringify(sessions));
  const beforeWaiting = readFileSync(eventPath, 'utf8');
  const blocked = await follow(running);
  assert.match(blocked.detail ?? '', /waiting for get_session approval/);
  assert.equal(readFileSync(eventPath, 'utf8'), beforeWaiting);
  console.log('Pinned helper waiting for approval: reported. Native actions during wait: 0.');
  const seeded = [helper, running, released, stopped, next, waiting, ...fillers];
  assert.equal(events.filter(({ kind, id }) => kind === 'import' && !seeded.includes(id!)).length, 0);
  assert.equal(events.filter(({ kind }) => kind === 'compacted-refused').length, 0);
  assert.equal(events.filter(({ kind }) => kind === 'rc-off').length, 0);
  console.log(
    'Follow links: 5. Re-brief acknowledgements: 6. Released workers archived: 0. Replacement imports: 0. Auto mode refusals: 1. Retries after denial: 0. Remote Control off requests: 0.'
  );
} finally {
  socket.close();
  await app.cleanup();
}
