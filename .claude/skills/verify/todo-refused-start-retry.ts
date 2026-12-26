import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { setModelsCache } from '../../../packages/daemon/src/lib/model-service.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import {
  createNeoOperations,
  createNeoService,
} from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'));
const folder = join(run, 'workspace');
mkdirSync(folder);
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
globalThis.fetch = (() => {
  throw new Error('External HTTP disabled');
}) as typeof fetch;

const MODEL = 'synthetic-deepseek';
const LEVEL_REFUSAL = 'OXAP DeepSeek does not take a thinking level.';
const evidence: Record<string, unknown> = {};
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
  },
  verbose: false,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  createSocket: createLocalSocket,
  url: `ws://127.0.0.1:${app.server.port}/ws`,
});
hub.registerTransport(transport);
const service = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
try {
  assert.notEqual(app.server.port, 8399);
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const now = Date.now();
  const root = 'neo:00000000-0000-4000-8000-000000014902';
  const db = app.db.getDatabase();
  await app.db.createSession({
    id: root,
    title: 'Synthetic Neo',
    workspacePath: folder,
    createdAt: new Date(now).toISOString(),
    lastActiveAt: new Date(now).toISOString(),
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
  } as never);
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const provider = app.db.providers.getProviderByProviderId('opencode');
  const configJson = JSON.stringify({ harness: 'oxap-opencode-dsh', harnessSettings: {} });
  if (provider)
    db.prepare("UPDATE providers SET config_json = ? WHERE provider_id = 'opencode'").run(configJson);
  else
    db.prepare(
      `INSERT INTO providers (id, provider_id, display_name, kind, auth_type, config_json, created_at, updated_at)
       VALUES ('synthetic', 'opencode', 'Synthetic', 'built_in', 'api_key', ?, 1, 1)`
    ).run(configJson);
  setModelsCache(
    new Map([
      ['global', [{ id: MODEL, name: MODEL, alias: MODEL, provider: 'opencode', available: true }]],
    ]) as never
  );

  const efforts: unknown[] = [];
  let open = false;
  const original = app.sessionManager.getOperationRegistry();
  const neoOperations = createNeoOperations(service);
  const neoNames = new Set(neoOperations.map(({ name }) => name));
  const registry = createOperationRegistry([
    ...neoOperations,
    ...original.entries
      .filter(({ name }) => !neoNames.has(name))
      .map((entry) =>
        entry.name === 'work.start'
          ? {
              ...entry,
              execute: async (input: never, caller: never) => {
                efforts.push((input as { effort?: string }).effort);
                if (!open) return entry.execute(input, caller);
                return {
                  ok: true,
                  value: {
                    ref: { adapter: 'hyperneo', id: `worker-${efforts.length}` },
                    title: 'Synthetic worker',
                    place: { machine: 'laptop', name: 'workspace', folder },
                    status: 'running',
                    lastActivityAt: Date.now(),
                  },
                };
              },
            }
          : entry
      ),
  ] as never);
  app.sessionManager.setOperationRegistryProvider(() => registry);
  await transport.connect();

  const { todos, todoSessions } = service;
  const add = (id: string) => {
    todos.openMatter({
      id: `ask-${id}`,
      sessionId: root,
      projectId: null,
      originMessageId: null,
      title: id,
      request: 'Synthetic work',
      createdAt: now,
    });
    todos.addTodo(
      id,
      `ask-${id}`,
      {
        title: id,
        doneWhen: 'Observed',
        check: null,
        named: null,
        instruction: 'Do it.',
        approvedAt: now,
      },
      now
    );
    todoSessions.create(
      id,
      {
        verb: 'start',
        adapter: 'hyperneo',
        provider: 'opencode',
        model: MODEL,
        effort: 'medium',
      },
      true
    );
  };
  const proceed = (input: object) =>
    hub.request<{ ok: boolean; reason?: string }>('operation.invoke', {
      name: 'neo.todo.continue',
      input,
    });
  const state = (id: string) => {
    const todo = todos.getTodo(id)!;
    return {
      state: todo.state,
      blockedReason: todo.blockedReason,
      uncertain: todoSessions.readStartInterrupted(id),
    };
  };

  add('refused');
  await service.todoRunner.start('refused');
  evidence.refused = { ...state('refused'), efforts: [...efforts] };
  console.log('after the driver refused:', JSON.stringify(evidence.refused));
  assert.equal(state('refused').state, 'blocked');
  assert.equal(state('refused').uncertain, false, 'a refusal is not an uncertain start');
  assert.match(state('refused').blockedReason ?? '', /unsupported_model: .*OXAP/i);
  assert(!state('refused').blockedReason?.includes(LEVEL_REFUSAL), 'no effort reaches the driver');
  assert.deepEqual([...new Set(efforts)], ['off']);

  open = true;
  assert.equal((await proceed({ todoId: 'refused' })).ok, true);
  assert.equal(state('refused').state, 'doing');

  add('stored');
  todos.updateTodo(
    todos.getTodo('stored')!,
    {
      state: 'blocked',
      startedAt: now,
      blockedBy: 'failure',
      blockedReason: `Could not start: ${LEVEL_REFUSAL}`,
    },
    now
  );
  todoSessions.recordStartInterrupted('stored');
  const before = efforts.length;
  const kept = await proceed({ todoId: 'stored' });
  assert.equal(kept.ok, false);
  assert.match(String(kept.reason), /start_uncertain.*noSession/);
  assert.equal(efforts.length, before, 'no duplicate start');
  const cleared = await proceed({ todoId: 'stored', noSession: true });
  assert.equal(cleared.ok, true, JSON.stringify(cleared));
  assert.equal(efforts.length, before + 1, 'one start');
  assert.equal(efforts.at(-1), 'off');
  assert.deepEqual([state('stored').state, state('stored').uncertain], ['doing', false]);
  evidence.stored = { kept, after: state('stored'), efforts };
  console.log('PASS: refused start retried; stored uncertain start cleared with one start');
} catch (error) {
  evidence.error = String(error);
  throw error;
} finally {
  await transport.close();
  await service.dispose();
  await app.cleanup();
  writeFileSync(
    join(run, 'evidence/todo-refused-start-retry.json'),
    JSON.stringify(evidence, null, 2)
  );
}
