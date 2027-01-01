import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { Result, WorkDetail } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { releaseNeoTodoWorkers } from '../../../packages/daemon/src/lib/neo/todo-release.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { workerWorkLocations } from '../../../packages/daemon/src/lib/work-locations.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { recordWorkerStarted } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { observeSlowFile } from './slow-file.ts';

const [mode, runText] = process.argv.slice(-2);
const run = resolve(runText);
assert(mode === 'present' || mode === 'missing');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
const data = join(run, 'data');
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
for (const name of ['gh', 'open', 'ps', 'claude'])
  writeFileSync(join(run, 'bin', name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
process.chdir(run);
const folder = join(run, 'worker');
if (mode === 'present') mkdirSync(folder);
const probeFolder = join(workerWorkLocations(folder).scratch, 'probe');
mkdirSync(probeFolder, { recursive: true });
mkdirSync(join(run, 'evidence'));
const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(data, 'daemon.db'), workspaceRoot: run }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
const ws = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (url) => createLocalSocket(url, join(data, 'local-rpc.credential')),
});
hub.registerTransport(ws);
const ref = (id: string) => ({ adapter: 'hyperneo', id });
const status = async (id: string) => {
  const result = await hub.request<Result<WorkDetail>>('operation.invoke', {
    name: 'work.status',
    input: { ref: ref(id) },
  });
  assert(result.ok, JSON.stringify(result));
  return result.value;
};
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  await ws.connect();
  const raw = app.db.getDatabase();
  const todos = new NeoAskTodoRepository(raw);
  const sessions = new NeoTodoSessionRepository(raw);
  const registry = app.sessionManager.getOperationRegistry();
  const now = new Date().toISOString();
  for (const [id, workspacePath] of [['worker', folder], ['probe', probeFolder]]) {
    await app.db.createSession({
      id, workspacePath, title: id, status: 'active', createdAt: now, lastActiveAt: now,
      config: { queryMode: 'manual' },
      metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0 },
    });
  }
  const createdAt = Date.now() - 60_000;
  const matter = todos.openMatter({
    id: 'proof', sessionId: 'neo:release-proof', projectId: null, originMessageId: null,
    title: 'Release proof', request: 'Release proof', createdAt,
  });
  const todo = todos.addTodo('finished', matter.id, {
    title: 'Finish', instruction: null, check: null, doneWhen: 'Done', named: null,
  }, createdAt);
  sessions.create(todo.id, { verb: 'start', adapter: 'hyperneo' });
  sessions.recordRef(todo.id, ref('worker'));
  recordWorkerStarted(raw, ref('worker'), {
    startedBy: matter.sessionId, todoId: todo.id, machine: 'fixture', harness: 'hyperneo',
  });
  const finishedAt = createdAt + 1000;
  todos.updateTodo(todo, { state: 'done', finishedAt }, finishedAt);
  assert.equal((await status('worker')).execution?.directory, folder);
  assert(!(await status('probe')).archived);
  await observeSlowFile(run, folder, 'access', async () => {
    const warnings: string[] = [];
    await releaseNeoTodoWorkers(sessions,
      (actor, name, input) => invokeOperation(registry, name, input, actor),
      (message) => warnings.push(message));
    const outcome = {
      workerArchived: (await status('worker')).archived === true,
      probeArchived: (await status('probe')).archived === true,
      warnings: warnings.length,
    };
    writeFileSync(join(run, 'evidence/outcome.json'), JSON.stringify(outcome));
    assert.deepEqual(outcome, { workerArchived: true, probeArchived: mode === 'present', warnings: 0 });
  });
} finally {
  await ws.close();
  hub.cleanup();
  await app.cleanup();
}
