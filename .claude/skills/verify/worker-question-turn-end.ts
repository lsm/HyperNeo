process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { SDKMessage } from '@hyperneo/shared/sdk';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { waitForSdkBodyCopy } from './wait-for-sdk-body-copy.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const name of ['workspace', 'evidence', 'bin'])
  mkdirSync(join(run, name), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

const app = await createDaemonApp({
  config: {
    ...getConfig({
      port: 0,
      host: '127.0.0.1',
      dbPath: join(run, 'data/daemon.db'),
      workspaceRoot: join(run, 'workspace'),
    }),
    disableGoalProcessing: true,
  },
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
await app.spaceRuntimeService.ready();
await app.jobProcessor.stop();
const db = app.db.getDatabase();
await waitForSdkBodyCopy(db);
const service = createNeoService(
  app.db,
  app.sessionManager,
  app.messageHub,
  app.internalEventBus
);
const report: Record<string, unknown> = {};
const root = 'neo:00000000-0000-4000-8000-000000014500';
const seed = (id: string) =>
  app.db.createSession({
    id,
    title: 'Synthetic worker',
    workspacePath: join(run, 'workspace'),
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: {
      messageCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalCost: 0,
      toolCallCount: 0,
    },
  });
const userTurn = (worker: string, uuid: string, content: string) =>
  app.db.saveUserMessage(
    worker,
    {
      type: 'user',
      uuid,
      session_id: worker,
      parent_tool_use_id: null,
      message: { role: 'user', content },
    } as SDKMessage,
    'consumed'
  );
const resultTurn = (worker: string, result: string) =>
  app.db.saveSDKMessage(worker, {
    type: 'result',
    subtype: 'success',
    uuid: crypto.randomUUID(),
    parent_tool_use_id: null,
    is_error: false,
    result,
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: {},
    permission_denials: [],
  } as SDKMessage);
const invoke = async (name: string, input: unknown, sessionId: string) => {
  const outcome = await invokeOperation(app.sessionManager.getOperationRegistry(), name, input, {
    source: 'mcp',
    sessionId,
  });
  assert.equal(outcome.kind, 'completed', `${name}: ${JSON.stringify(outcome)}`);
  return (outcome as { value: Record<string, unknown> }).value;
};

try {
  await seed(root);
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const worker = 'synthetic-worker';
  const ref = { adapter: 'hyperneo', id: worker };
  const at = Date.now();
  await seed(worker);
  const ask = service.todos.openMatter({
    id: 'ask',
    sessionId: root,
    projectId: null,
    originMessageId: null,
    title: 'Plan',
    request: 'Plan',
    createdAt: at,
  });
  const todo = service.todos.addTodo(
    'todo',
    ask.id,
    {
      title: 'Build',
      doneWhen: 'Synthetic evidence exists',
      check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'missing') } },
      instruction: 'Synthetic assigned work',
      named: null,
    },
    at
  );
  service.todoSessions.create(todo.id, { verb: 'send', ref });
  service.todoSessions.recordRef(todo.id, ref, at);
  service.todos.updateTodo(todo, { state: 'doing', startedAt: at }, at);

  report.filed = await invoke(
    'message.send',
    {
      to: root,
      kind: 'question',
      text: 'Which destination should this go to?',
      question: {
        todoId: todo.id,
        title: 'Choose a destination',
        options: ['Staging', 'Production'],
        language: 'en',
      },
    },
    worker
  );
  const staged = service.todoSessions.readNudge(todo.id);
  assert(staged?.workerQuestion, 'the worker report staged a question');

  await new Promise((done) => setTimeout(done, 20));
  app.db.saveSDKMessage(worker, {
    type: 'result',
    subtype: 'success',
    uuid: crypto.randomUUID(),
    parent_tool_use_id: null,
    is_error: false,
    result: 'Asked Neo. Waiting.',
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: {},
    permission_denials: [],
  } as SDKMessage);
  db.prepare('UPDATE sessions SET last_active_at = ? WHERE id = ?').run(
    new Date().toISOString(),
    worker
  );
  await service.refreshDriverWork();
  const ended = service.todoSessions.readNudge(todo.id);
  assert.notEqual(ended?.since, staged.since, 'the ended turn started a new incident');
  report.stagedAfterTurnEnd = ended?.workerQuestion?.title ?? null;

  const relayed = await invoke(
    'neo.question.ask',
    { kind: 'relay', todoId: todo.id, text: 'Deploy where?', options: ['Staging', 'Production'] },
    root
  );
  report.relayed = relayed;
  console.log(JSON.stringify(report));
  assert.equal(relayed.ok, true, JSON.stringify(relayed));
  assert.equal(service.todos.listQuestions(ask.id).length, 1);
  report.passed = true;
  console.log('PASS: a worker question is relayed after the worker turn ended');
} catch (error) {
  report.error = String(error);
  throw error;
} finally {
  await service.dispose();
  await app.cleanup();
  writeFileSync(
    join(run, 'evidence/worker-question-turn-end.json'),
    JSON.stringify(report, null, 2)
  );
}
