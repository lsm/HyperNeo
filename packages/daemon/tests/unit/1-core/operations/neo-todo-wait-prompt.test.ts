import { afterEach, describe, expect, test } from 'bun:test';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { WorkRef } from '../../../../src/lib/drivers/types.ts';
import { wireNeoTodoMutations } from '../../../../src/lib/neo/todo-mutation-operation.ts';
import {
  admitNeoTodoWait,
  createNeoTodoOperations,
} from '../../../../src/lib/neo/todo-operations.ts';
import { createNeoTodoRunner } from '../../../../src/lib/neo/todo-runner.ts';
import { invokeOperation, type OperationOutcome } from '../../../../src/lib/operations/invoke.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const completed = (value: unknown): OperationOutcome =>
  ({ kind: 'completed', value }) as OperationOutcome;

const question = {
  id: 'claude-wait:5',
  at: 5,
  wait: 5,
  text: 'Claude Code is waiting for you in the app: permission.',
  actions: [],
  answerInApp: true as const,
};

function world() {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  db.prepare(
    "INSERT INTO neo_conversation (singleton,id,created_at) VALUES (1,'conversation',0)"
  ).run();
  const store = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  const statusReads: string[] = [];
  let status: OperationOutcome = completed({
    ok: true,
    value: { status: 'running', lastActivityAt: 1 },
  });
  const gateway = gatewayFor(db);
  const write = gateway.run.bind(gateway);
  const runner = createNeoTodoRunner({
    limits: () => ({ running: 99, perGroup: 99 }),
    write,
    store,
    sessions,
    invoke: async (_caller, name) => {
      if (name === 'work.start')
        return completed({ ok: true, value: { ref: { adapter: 'hyperneo', id: 'w-1' } } });
      if (name !== 'work.status') return completed({ ok: true, value: {} });
      statusReads.push(name);
      return status;
    },
    packs: () => [],
    tell: async () => {},
    attend: async () => {},
    changed: () => {},
  });
  store.openMatter({
    id: 'ask',
    projectId: null,
    sessionId: 'neo',
    originMessageId: 'm1',
    title: 'Settings review',
    request: 'Settings review',
    createdAt: 1,
  });
  const todo = store.addTodo(
    'step',
    'ask',
    {
      approvedAt: 1,
      title: 'step',
      doneWhen: 'done',
      check: null,
      instruction: 'Do it.',
      named: null,
    },
    1
  );
  sessions.create(todo.id, {
    verb: 'start',
    adapter: 'hyperneo',
    place: { machine: 'laptop', name: 'repo', folder: '/repo' },
  });
  const controls = { ...runner, resolveTarget: async (ref: WorkRef) => ({ value: ref }) };
  const registry = createOperationRegistry(
    wireNeoTodoMutations(
      (writePause) =>
        createNeoTodoOperations(
          store,
          sessions,
          controls,
          () => [],
          () => null,
          undefined,
          undefined,
          writePause
        ),
      {
        gateway,
        write,
        packs: () => [],
        artifact: () => null,
        stop: runner.stop,
        userFolder: '/synthetic',
        resolveTarget: controls.resolveTarget,
        advance: runner.advance,
        changed: () => {},
        project: async (todos) => [...todos],
      }
    )
  );
  const wait = () =>
    invokeOperation(
      registry,
      'neo.todo.wait',
      { todoId: todo.id, reason: 'Wait an hour.', reviewAt: Date.now() + 3_600_000 },
      { source: 'mcp', role: 'neo', sessionId: 'neo' }
    );
  return {
    db,
    sessions,
    statusReads,
    wait,
    runner,
    id: todo.id,
    todo: () => store.getTodo(todo.id) as NeoTodo,
    live: (value: Record<string, unknown>) => {
      status = completed({ ok: true, value: { lastActivityAt: 1, ...value } });
    },
    fail: () => {
      status = completed({ ok: false, reason: 'busy' });
    },
  };
}

let current: ReturnType<typeof world> | null = null;
afterEach(() => {
  current?.db.close();
  current = null;
});

describe('neo.todo.wait while the worker is at a prompt', () => {
  test('a step without a worker has no prompt to read', async () => {
    const w = (current = world());
    w.fail();
    expect(await w.wait()).toMatchObject({ kind: 'completed', value: { ok: true } });
    expect(w.statusReads).toEqual([]);
  });

  test('a failed read refuses and claims nothing; the next read picks the text', async () => {
    const w = (current = world());
    await w.runner.fill();
    expect(w.todo().state).toBe('doing');
    w.sessions.recordLive(w.id, 'needs_you', undefined);
    const claimedAt = 1_000;
    expect(w.sessions.claimNeedsYou(w.id, claimedAt)).not.toBeNull();
    const before = w.todo();
    w.fail();
    for (const _ of [1, 2])
      expect(await w.wait()).toMatchObject({
        kind: 'completed',
        value: { ok: false, reason: expect.stringMatching(/^worker_status_unavailable:/) },
      });
    expect(w.todo()).toEqual(before);
    expect(w.sessions.readNeedsYouSince(w.id)).toBe(claimedAt);
    expect(w.sessions.readLiveStatus(w.id)).toBe('needs_you');

    w.live({ status: 'needs_you' });
    expect(await w.wait()).toMatchObject({
      kind: 'completed',
      value: {
        ok: false,
        reason: expect.stringMatching(/^worker_at_prompt:.*"I answered in the app"/),
      },
    });
    w.live({ status: 'needs_you', turnQuestion: question });
    expect(await w.wait()).toMatchObject({
      kind: 'completed',
      value: { ok: false, reason: expect.stringMatching(/^worker_at_prompt:.*kind: "relay"/) },
    });
    expect(w.todo()).toEqual(before);

    w.live({ status: 'running' });
    expect(await w.wait()).toMatchObject({
      kind: 'completed',
      value: { ok: true, todo: { blockedBy: 'waiting' } },
    });
  });

  test('a failed read with a stored running status does not refuse', async () => {
    const w = (current = world());
    await w.runner.fill();
    w.sessions.recordLive(w.id, 'running', undefined);
    w.fail();
    expect(await w.wait()).toMatchObject({ kind: 'completed', value: { ok: true } });
  });

  test('ending a wait is accepted at a prompt', () => {
    expect(
      admitNeoTodoWait({ todoId: 'step', reason: null, prompt: 'question' }, Date.now())
    ).toEqual({ value: { todoId: 'step', wait: null } });
  });
});
