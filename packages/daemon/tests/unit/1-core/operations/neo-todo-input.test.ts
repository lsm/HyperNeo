import { approveMatter } from '../../helpers/approved-matter.ts';
import { withTodoOperationWork } from '../../helpers/todo-work.ts';
import { existingTodoTarget } from '../../helpers/todo-check-packs.ts';
import { afterEach, expect, test } from 'bun:test';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { wireNeoTodoMutations } from '../../../../src/lib/neo/todo-mutation-operation.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import { createCoreTodoPack } from '../../../../src/lib/neo/core-todo-checks.ts';
import {
  createNeoTodoOperations,
  NeoTodoDraftSchema,
} from '../../../../src/lib/neo/todo-operations.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});
function fixture() {
  const db = new Database(':memory:');
  cleanup.push(() => db.close());
  runMigrations(db, () => {});
  createTables(db);
  const store = new NeoAskTodoRepository(db);
  approveMatter(
    store,
    store.openMatter({
      id: 'ask',
      sessionId: 'neo',
      projectId: null,
      originMessageId: null,
      title: 'Observe result',
      sourcePlan: null,
      request: 'Observe',
      createdAt: 1,
    })
  );
  const ops = createNeoTodoOperations(
    store,
    new NeoTodoSessionRepository(db),
    {
      readWorkerStatus: async () => null,
      resolveTarget: existingTodoTarget,
      recompute: async (todo, patch) => store.updateTodo(todo, patch, Date.now()),
      advance: async () => {},
      proceed: async () => ({ ok: false as const, reason: 'no worker' }),
      retry: async () => ({ ok: false as const, reason: 'no worker' }),
      stop: async () => null,
    },
    () => [createCoreTodoPack(db, async () => false)],
    () => null
  );
  const call = async (name: string, input: unknown) => {
    const op = ops.find((op) => op.name === name)!;
    return (await op.execute(op.inputSchema.parse(withTodoOperationWork(name, input)), {
      source: 'mcp',
      role: 'neo',
      sessionId: 'neo',
    })) as { ok: boolean; todo?: NeoTodo; reason?: string };
  };
  return { store, ops, call, db };
}
const check = { pack: 'core', kind: 'evidence', params: { path: '/synthetic/result.txt' } };

test('new todo inputs require a check and expose no free-text completion input', () => {
  expect(NeoTodoDraftSchema.safeParse({ title: 'Verify', doneWhen: 'Remember it' }).success).toBe(
    false
  );
  expect(
    NeoTodoDraftSchema.safeParse({ plan: false, after: [], title: 'Verify', check: null }).success
  ).toBe(false);
  const parsed = NeoTodoDraftSchema.parse({
    plan: false,
    after: [],
    title: 'Verify',
    instruction: 'Verify the file.',
    check,
    doneWhen: 'Ignore this',
  });
  expect(parsed).not.toHaveProperty('doneWhen');
});

test('add derives completion text and rejects unsupported check packs and kinds', async () => {
  const { call, store } = fixture();
  const added = await call('neo.todo.add', {
    plan: false,
    after: [],
    askId: 'ask',
    title: 'Verify',
    instruction: 'Verify the file.',
    check,
  });
  expect(added).toMatchObject({
    ok: true,
    todo: { doneWhen: 'File /synthetic/result.txt exists.', check },
  });
  for (const invalid of [
    { ...check, pack: 'unknown' },
    { ...check, kind: 'typo' },
  ])
    expect(
      await call('neo.todo.add', {
        plan: false,
        after: [],
        askId: 'ask',
        title: 'Invalid',
        instruction: 'Verify the file.',
        check: invalid,
      })
    ).toMatchObject({ ok: false });
  expect(store.listTodos('ask')).toHaveLength(1);
});

test('add rejects a todo that claims to be a worker request', async () => {
  const { call, store } = fixture();
  await expect(
    call('neo.todo.add', {
      plan: false,
      after: [],
      askId: 'ask',
      title: 'Hidden',
      check,
      named: { requestFrom: 'session-w' },
    })
  ).rejects.toThrow('Leave requestFrom out of named');
  expect(store.listTodos('ask')).toHaveLength(0);
});

test('legacy rows remain readable and a check edit replaces their old completion wording', async () => {
  const { store, ops, db } = fixture();
  const legacy = store.addTodo(
    'legacy',
    'ask',
    { title: 'Old', doneWhen: 'Remember it', check: null, instruction: null, named: null },
    1
  );
  expect(store.getTodo(legacy.id)).toMatchObject({ check: null, doneWhen: 'Remember it' });
  const edit = ops.find((op) => op.name === 'neo.todo.edit')!;
  expect(edit.inputSchema.parse({ todoId: legacy.id, doneWhen: 'Override' })).toMatchObject({
    todoId: legacy.id,
    doneWhen: 'Override',
  });
  const gateway = gatewayFor(db);
  const live = wireNeoTodoMutations(() => ops, {
    gateway,
    write: gateway.run.bind(gateway),
    userFolder: '/synthetic',
    packs: () => [createCoreTodoPack(db, async () => false)],
    artifact: () => null,
    stop: async () => null,
    resolveTarget: existingTodoTarget,
    advance: async () => {},
    changed: () => {},
    project: async (todos) => [...todos],
  });
  const outcome = await invokeOperation(
    createOperationRegistry(live),
    'neo.todo.edit',
    withTodoOperationWork('neo.todo.edit', {
      todoId: legacy.id,
      check,
      addUrls: ['https://github.com/example/project/pull/42'],
    }) as Record<string, unknown>,
    { source: 'mcp', role: 'neo', sessionId: 'neo' }
  );
  const edited = outcome.kind === 'completed' ? outcome.value : outcome;
  expect(edited).toMatchObject({
    ok: true,
    todo: { check, doneWhen: 'File /synthetic/result.txt exists.' },
  });
});
