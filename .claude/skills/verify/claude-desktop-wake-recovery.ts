import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import {
  probeLiveClaudeSessions,
  sendClaudeMessage,
  sharedLiveSessions,
  type ClaudeDesktopAdapterDeps,
} from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import { openCurrentDesktopHelper } from '../../../packages/daemon/src/lib/drivers/claude-remote-control.ts';
import type { Result, WorkDetail } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { spawnProcess } from '../../../packages/daemon/src/lib/runtime-spawn/index.ts';
import {
  CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF,
  CLAUDE_DESKTOP_WAKE_BRIEF,
  CLAUDE_DESKTOP_WAKE_REQUEST,
  fillPrompt,
} from '../../../packages/prompts/src/mod.ts';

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
function seed(title: string, text: string, state: 'running' | 'stopped' | 'remote', id = crypto.randomUUID()) {
  for (const [command, ...args] of [
    ['claude', '-p', '--session-id', id, '-n', title, '--permission-mode', 'auto', '--', text],
    ['script', '-q', '/dev/null', 'claude', '--desktop', '--resume', id],
  ]) {
    const result = spawnSync(command, args, { cwd: home, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  if (state === 'stopped') {
    const statePath = join(evidence, 'native-sessions.json');
    const sessions: { id: string; pid: number }[] = JSON.parse(readFileSync(statePath, 'utf8'));
    sessions.find((session) => session.id === id)!.pid = 0;
    writeFileSync(statePath, JSON.stringify(sessions));
  } else if (state === 'remote') {
    const path = join(scope, `local_${id}.json`);
    const record = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...record, remoteControlUserEnabled: true }));
  }
  return id;
}

seed('neo-helper', 'Toggle Remote Control fixture', 'running');
const refusing = seed('desktop-wake', 'Refusing wake fixture', 'stopped');
const pinned = seed('desktop-wake', 'Refusing wake fixture', 'remote');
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
      data: { name, input: { ref: work } },
      }));
    });
  const before = await rpc<Result<WorkDetail>>('work.status');
  assert(before.ok && before.value.remoteControl === false, JSON.stringify(before));
  const opened = await rpc<Result<{ delivered: boolean }>>('work.remoteControl');
  assert(opened.ok && opened.value.delivered, JSON.stringify(opened));
  const after = await rpc<Result<WorkDetail>>('work.status');
  assert(after.ok && after.value.remoteControl && after.value.remoteLink, JSON.stringify(after));

  const events: { kind: string; id?: string; helper?: string; text?: string }[] = readFileSync(
    join(evidence, 'native-events.jsonl'), 'utf8'
  ).trim().split('\n').map((line) => JSON.parse(line));
  const replacements = events.filter(
    (event) => event.kind === 'prepare' && event.text === CLAUDE_DESKTOP_WAKE_BRIEF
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
  const refused = await rpc<Result<{ delivered: boolean }>>('work.remoteControl', {
    ...ref,
    id: `local_${headless}`,
  });
  assert(!refused.ok && refused.reason === 'not_delivered', JSON.stringify(refused));
  assert.match(refused.detail, /outside Claude Desktop/);
  const helperRecord = JSON.parse(
    readFileSync(join(scope, `local_${replacements[0].id}.json`), 'utf8')
  );
  assert(!helperRecord.isArchived, 'A headless start must leave the healthy wake helper available');
  console.log('Competing headless starts: 1. Healthy helpers archived: 0.');

  const oldId = crypto.randomUUID();
  seed(`desktop-helper-000000000000-${oldId}`, 'Outdated brief', 'running', oldId);
  const deps: ClaudeDesktopAdapterDeps = {
    sessionsDir: join(scope, '..', '..'),
    projectsDir: join(home, '.claude', 'projects'),
    machine: 'synthetic',
    liveSessions: sharedLiveSessions(spawnProcess).fresh,
    spawn: spawnProcess,
    folderExists: existsSync,
    makeFolder: mkdirSync,
    homeDir: home,
    gitCheckout: async () => null,
    newId: () => crypto.randomUUID(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: Date.now,
  };
  const first = await openCurrentDesktopHelper(deps);
  assert('value' in first, JSON.stringify(first));
  assert.notEqual(first.value.record.cliSessionId, oldId);
  const isArchived = (id: string) =>
    JSON.parse(readFileSync(join(scope, `local_${id}.json`), 'utf8')).isArchived;
  assert.equal(isArchived(oldId), true);
  const worker = seed('Worker for unified helper', 'Idle worker fixture', 'stopped');
  const request = fillPrompt(CLAUDE_DESKTOP_WAKE_REQUEST, {
    request: JSON.stringify({ session_id: `local_${worker}`, message: 'Reply only: ready' }),
  });
  writeFileSync(join(evidence, 'fault'), 'unified-refuse');
  await sendClaudeMessage(first.value.record, first.value.liveSessions, request, deps);
  const stopped = await probeLiveClaudeSessions(deps);
  assert('value' in stopped && !stopped.value.some((session) => session.sessionId === worker));
  const replacement = await openCurrentDesktopHelper(deps, first.value.record.sessionId);
  assert('value' in replacement, JSON.stringify(replacement));
  assert.notEqual(replacement.value.record.sessionId, first.value.record.sessionId);
  assert.equal(isArchived(first.value.record.cliSessionId), true);
  writeFileSync(join(evidence, 'fault'), 'wake-recovery');
  const forwarded = await sendClaudeMessage(
    replacement.value.record, replacement.value.liveSessions, request, deps
  );
  assert(forwarded.ok && forwarded.value.delivered, JSON.stringify(forwarded));
  const workerStatus = await rpc<Result<WorkDetail>>('work.status', { ...ref, id: `local_${worker}` });
  assert(workerStatus.ok && workerStatus.value.ref.id === `local_${worker}`, JSON.stringify(workerStatus));
  const running = await probeLiveClaudeSessions(deps);
  assert('value' in running && running.value.some(
    (session) => session.sessionId === worker && session.owner === 'desktop'
  ));
  const reused = await openCurrentDesktopHelper(deps);
  assert('value' in reused && reused.value.record.sessionId === replacement.value.record.sessionId);
  const prepares = readFileSync(join(evidence, 'native-events.jsonl'), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line))
    .filter((event) => event.kind === 'prepare' && event.text === CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF);
  assert.equal(prepares.length, 2);
  console.log('Old briefs retired: 1. Failed helpers replaced: 1. Current helpers reused: 1. Confirmed Desktop forwards: 1.');
} finally {
  socket.close();
  await app.cleanup();
}
