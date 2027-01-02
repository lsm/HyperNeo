import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { desktopHelperTitle } from '../../../packages/daemon/src/lib/drivers/claude-remote-control.ts';
import type { Result, WorkStarted } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { releaseNeoTodoWorkers } from '../../../packages/daemon/src/lib/neo/todo-release.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF } from '../../../packages/prompts/src/mod.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = process.argv.at(-1)!;
const home = join(run, 'home');
const data = join(run, 'data');
const workspace = join(run, 'workspace');
const evidence = join(run, 'evidence');
const scope = join(
  home,
  'Library/Application Support/Claude/claude-code-sessions/synthetic/account'
);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, home);
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
for (const directory of [evidence, workspace]) mkdirSync(directory);
const cli = fileURLToPath(
  new URL('../../../packages/daemon/tests/fixtures/claude-b1-cli.ts', import.meta.url)
);
for (const [name, setup] of [
  ['claude', ''],
  ['script', "process.argv.push('--synthetic-desktop-import');"],
]) {
  writeFileSync(
    join(run, 'bin', name),
    `#!/usr/bin/env bun\n${setup}\nawait import(${JSON.stringify(cli)});\n`,
    { mode: 0o700 }
  );
}
writeFileSync(join(run, 'bin', 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const helper = crypto.randomUUID();
execFileSync(
  'claude',
  [
    '-p',
    '--session-id',
    helper,
    '-n',
    desktopHelperTitle(helper),
    '--permission-mode',
    'auto',
    '--',
    CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF,
  ],
  { cwd: home }
);
execFileSync('script', ['-q', '/dev/null', 'claude', '--desktop', '--resume', helper], {
  cwd: home,
});
const fault = join(evidence, 'fault');
writeFileSync(fault, 'refused');
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(data, 'daemon.db') }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
const socket = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: createLocalSocket,
});
hub.registerTransport(socket);
const observed: Record<string, unknown> = {};
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  await socket.connect();
  const raw = app.db.getDatabase();
  const todos = new NeoAskTodoRepository(raw);
  const sessions = new NeoTodoSessionRepository(raw);
  const todoId = 'refused-opening';
  const title = 'Synthetic imported worker';
  const now = Date.now();
  const matter = todos.openMatter({
    id: 'archive-proof',
    sessionId: 'neo:fixture',
    projectId: null,
    originMessageId: null,
    title,
    request: 'Synthetic request',
    createdAt: now,
  });
  const todo = todos.addTodo(
    todoId,
    matter.id,
    {
      title,
      doneWhen: 'Synthetic completion',
      instruction: null,
      named: null,
      check: null,
    },
    now
  );
  const result = await hub.request<Result<WorkStarted>>(
    'operation.invoke',
    {
      name: 'work.start',
      input: {
        adapter: 'claude-desktop',
        todoId,
        title,
        model: 'claude-opus-5-5',
        effort: 'medium',
        message: 'Synthetic first task input',
        place: { machine: hostname(), folder: workspace, name: 'Synthetic project' },
      },
    },
    { timeout: 180_000 }
  );
  observed.start = result;
  assert(!result.ok && result.detail.includes('Retained imported session'), JSON.stringify(result));
  const records = () =>
    readdirSync(scope).map((name) => JSON.parse(readFileSync(join(scope, name), 'utf8')));
  const imported = records().filter((record) => record.title === title);
  assert.equal(imported.length, 1);
  const ref = { adapter: 'claude-desktop', id: imported[0].sessionId };
  assert.equal(imported[0].isArchived ?? false, false);
  todos.updateTodo(todo, { state: 'done', finishedAt: Date.now() }, Date.now());
  const candidates = await sessions.read('finishedWorkers', now - 1);
  observed.imported = imported.length;
  observed.releaseCandidates = candidates.map((candidate) => candidate.ref);
  assert.deepEqual(
    observed.releaseCandidates,
    [ref],
    'the refused opening remains eligible for archive'
  );
  assert.equal(sessions.readRef(todoId), null);

  writeFileSync(fault, '');
  const registry = app.sessionManager.getOperationRegistry();
  await releaseNeoTodoWorkers(
    sessions,
    (caller, name, input) => invokeOperation(registry, name, input, caller),
    (message, error) => console.log(message, error)
  );
  observed.archived = records().find((record) => record.sessionId === ref.id)?.isArchived === true;
  assert.equal(observed.archived, true, 'the normal todo release archives the imported worker');
  console.log('PASS: imported=1, delivered=0, release candidates=1, archived=1');
} finally {
  await socket.close();
  await app.cleanup();
  writeFileSync(join(evidence, 'refused-opening.json'), JSON.stringify(observed, null, 2));
}
