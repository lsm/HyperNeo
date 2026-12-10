process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { SDKMessage } from '@hyperneo/shared/sdk';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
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
const root = 'neo:00000000-0000-4000-8000-000000012320';
const originalNow = Date.now;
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
const pause = () => new Promise((done) => setTimeout(done, 20));
const cases = ['none', 'delivery', 'transcript'] as const;

try {
  await seed(root);
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  for (const kind of cases) {
    const worker = `synthetic-${kind}`;
    const ref = { adapter: 'hyperneo', id: worker };
    const at = Date.now();
    await seed(worker);
    const ask = service.todos.openMatter({
      id: kind,
      sessionId: root,
      projectId: null,
      originMessageId: null,
      title: kind,
      request: 'Observe the blocker',
      createdAt: at,
    });
    const todo = service.todos.addTodo(
      kind,
      ask.id,
      {
        title: kind,
        doneWhen: 'Synthetic evidence exists',
        check: {
          pack: 'core',
          kind: 'evidence',
          params: { path: join(run, `missing-${kind}`) },
        },
        instruction: 'Synthetic assigned work',
        named: null,
      },
      at
    );
    const receipt = { executionId: worker, inputId: `${worker}-input` };
    service.todoSessions.create(kind, { verb: 'send', ref });
    service.todoSessions.recordRef(kind, ref, at);
    service.todoSessions.recordSent(kind, {
      inputBefore: at,
      opening: 'Synthetic assigned work',
      receipt,
    });
    service.todos.updateTodo(todo, { state: 'doing', startedAt: at }, at);
    const dispatch = await service.todoSessions.inputs.accept(
      kind,
      root,
      { verb: 'send', ref },
      'Synthetic assigned work',
      at
    );
    await service.todoSessions.inputs.recordOutcome(dispatch, { ref, receipt }, at);
    await userTurn(worker, receipt.inputId, 'Synthetic assigned work');
    await pause();
    await resultTurn(worker, 'Paused.\nBlocked (needs_human): Synthetic approval');
  }
  await service.refreshDriverWork();
  for (const kind of cases)
    assert(
      service.todoSessions.readNudge(kind)?.blockerReport?.triagedAt,
      `${kind}: the refresh recorded a triaged blocker report`
    );

  await pause();
  const deliveredTo = { adapter: 'hyperneo', id: 'synthetic-delivery' };
  const later = await service.todoSessions.inputs.accept(
    'delivery',
    root,
    { verb: 'send', ref: deliveredTo },
    'Go on',
    Date.now()
  );
  await service.todoSessions.inputs.recordOutcome(later, { ref: deliveredTo }, Date.now());
  await userTurn('synthetic-transcript', 'later-input', 'Go on');
  await pause();
  await resultTurn('synthetic-transcript', 'Looking again.');
  await pause();

  const before = new Map(
    cases.map((kind) => [kind, service.todoSessions.inputs.list(kind).length])
  );
  for (const kind of cases)
    db.prepare(
      `INSERT OR REPLACE INTO work_sessions
       (adapter, id, name, status, last_activity_at, updated_at) VALUES ('hyperneo', ?, 'W', 'done', 1, 1)`
    ).run(`synthetic-${kind}`);
  const remindersAt = async (minutes: number) => {
    Date.now = () => originalNow() + minutes * 60_000;
    await service.refreshDriverWork();
    return Object.fromEntries(
      cases.map((kind) => [
        kind,
        service.todoSessions.inputs.list(kind).length - before.get(kind)!,
      ])
    );
  };
  report.after15Minutes = await remindersAt(15);
  report.after25Minutes = await remindersAt(25);
  console.log(JSON.stringify(report));
  assert.deepEqual(report.after15Minutes, { none: 0, delivery: 0, transcript: 0 });
  assert.deepEqual(report.after25Minutes, { none: 0, delivery: 1, transcript: 1 });
  report.passed = true;
  console.log('PASS: only work after the blocker report clears its reminder hold');
} catch (error) {
  report.error = String(error);
  throw error;
} finally {
  Date.now = originalNow;
  await service.dispose();
  await app.cleanup();
  writeFileSync(
    join(run, 'evidence/blocker-nudge-hold.json'),
    JSON.stringify(report, null, 2)
  );
}
