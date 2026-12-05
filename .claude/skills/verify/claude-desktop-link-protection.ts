import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { readLiveClaudeSessions } from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import { runClaudeRemoteControlIdleOff } from '../../../packages/daemon/src/lib/drivers/claude-remote-control.ts';
import type { Result, WorkDetail } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { spawnProcess } from '../../../packages/daemon/src/lib/runtime-spawn/index.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { recordWorkerStarted, workStartedSessionReads } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';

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
seed('neo-helper', false);
const publication = seed('Recently published', true);
const oldPublication = seed('Earlier publication', true);
const card = seed('Open card', true);
const oldCard = seed('Older card', true);
const closedCard = seed('Closed card', true);
const unlinked = seed('Unlinked worker', true);
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(data, 'daemon.db') }),
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const outcomes: unknown[] = [];
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const registry = app.sessionManager.getOperationRegistry();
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
  for (const ref of [publication, oldPublication, card, oldCard, closedCard, unlinked])
    recordWorkerStarted(db, ref);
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
    store.openAsk({ id: ref.id, sessionId, projectId: null, originMessageId: null, title: ref.id, request: 'Follow the question worker', createdAt: now - age * minute });
    const saved = await invoke('neo.question.ask', {
      askId: ref.id, kind: 'reply', text: 'What should the worker do?', sourceSession: ref,
      retireWhen: { pack: 'core', kind: 'evidence', params: { path: join(run, 'not-created') } },
    });
    assert(saved.ok && saved.question.sourceSession.link, JSON.stringify(saved));
    db.prepare('UPDATE neo_questions SET created_at = ? WHERE id = ?')
      .run(now - age * minute, saved.question.id);
    if (ref === closedCard) assert(store.answerQuestion(saved.question, 'Continue', 'chat', now));
  }
  const sweep = await runClaudeRemoteControlIdleOff({
    sessionsDir,
    projectsDir: join(home, '.claude/projects'),
    homeDir: home,
    machine: 'synthetic',
    spawn: spawnProcess,
    liveSessions: () => readLiveClaudeSessions(spawnProcess),
    folderExists: existsSync,
    makeFolder: mkdirSync,
    gitCheckout: async () => null,
    newId: () => crypto.randomUUID(),
    now: () => now,
    sleep: async () => {},
    trustedWorker: (id) => app.db.gateway.call(workStartedSessionReads, 'trustedWorker', { adapter: 'claude-desktop', id }),
    linkedSession: (id, at) => app.db.gateway.call(workStartedSessionReads, 'linkedClaudeSession', id, at),
  });
  outcomes.push({ sweep });
  assert.deepEqual(sweep, { ok: true, value: { requested: 4 } });
  for (const [ref, remoteControl] of [[publication, true], [card, true], [oldPublication, false], [oldCard, false], [closedCard, false], [unlinked, false]] as const) {
    const result = await invokeOperation(registry, 'work.status', { ref }, caller);
    assert(result.kind === 'completed', JSON.stringify(result));
    const status = result.value as Result<WorkDetail>;
    assert(status.ok, JSON.stringify(status));
    assert.equal(status.value.remoteControl, remoteControl, status.value.title);
    outcomes.push({ title: status.value.title, remoteControl: status.value.remoteControl });
  }
  console.log('Remote Control kept: 2. Idle shutoffs: 4. Publication, open card, closed card and hard cap verified.');
} finally {
  await app.cleanup();
  writeFileSync(join(evidence, 'observed.json'), JSON.stringify(outcomes, null, 2));
}
