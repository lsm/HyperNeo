import { afterEach, describe, expect, test } from 'bun:test';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { WorkRef } from '../../../../src/lib/drivers/types.ts';
import { createNeoTodoOperations } from '../../../../src/lib/neo/todo-operations.ts';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';
import { DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import type { DbOp } from '../../../../src/storage/db-gateway/db-op.ts';
import { DB_OPS } from '../../../../src/storage/db-gateway/db-ops.ts';
import {
  NeoAskTodoRepository,
  type NeoTodoPatch,
} from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTodoCheckPacks } from '../../helpers/todo-check-packs.ts';

type Result = { ok: boolean; patch?: NeoTodoPatch; todo: NeoTodo; records?: string[] };

const owner: OperationCaller = { source: 'mcp', sessionId: 'neo', role: 'neo' };
const evidence = (name: string) => ({
  pack: 'core',
  kind: 'evidence',
  params: { path: `/synthetic/${name}` },
});
const urls = ['https://example.invalid/a', 'https://example.invalid/b'];
const unsupported = `check_urls_unsupported: URLs recorded without changing the check: ${urls.join(', ')}`;
const regenerated =
  "done_when_regenerated: doneWhen supplied with a check edit was replaced by the check's wording.";

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

function setup(patch: NeoTodoPatch = {}) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const packs = createTodoCheckPacks(db);
  const gateway = new DbGateway(':memory:', db);
  open.push(async () => {
    await gateway.close();
    db.close();
  });
  const store = new NeoAskTodoRepository(db);
  store.openMatter({
    id: 'ask',
    projectId: null,
    sessionId: 'neo',
    originMessageId: null,
    title: 'Copies',
    request: 'Edit a check',
    createdAt: 1,
  });
  store.addTodo(
    'first',
    'ask',
    { title: 'First', doneWhen: 'Old', check: evidence('old'), instruction: 'Go', named: null },
    1
  );
  if (Object.keys(patch).length) store.updateTodo(store.getTodo('first')!, patch, 2);
  const planner = async (input: object) => {
    const op = DB_OPS.get('neo.todoMutationReads') as DbOp<
      { method: string; args: unknown[] },
      Result
    >;
    return gateway.run(op, { method: 'plan', args: [{ todoId: 'first', ...input }, 10, []] });
  };
  const unused = async () => ({ ok: false as const, reason: 'unused' });
  const operation = async (input: object) => {
    const op = createNeoTodoOperations(
      store,
      new NeoTodoSessionRepository(db),
      {
        resolveTarget: async (ref: WorkRef) => ({ value: ref }),
        desktopAppName: async () => null,
        advance: async () => {},
        proceed: unused,
        retry: unused,
        stop: async () => null,
        recompute: async (todo: NeoTodo, change: NeoTodoPatch) =>
          store.updateTodo(todo, change, 10),
      } as unknown as Parameters<typeof createNeoTodoOperations>[2],
      () => packs,
      () => null
    ).find(({ name }) => name === 'neo.todo.edit')!;
    return (await op.execute(op.inputSchema.parse({ todoId: 'first', ...input }), owner)) as Result;
  };
  return { planner, operation };
}

describe('the two check edit copies', () => {
  test('only the operation copy records a replaced doneWhen', async () => {
    const edit = { kind: 'edit', check: evidence('new'), doneWhen: 'Mine' };
    const planned = await setup().planner(edit);
    expect(planned.patch?.doneWhen).toBe('File /synthetic/new exists.');
    expect(planned.records).toBeUndefined();
    const { kind: _kind, ...input } = edit;
    const written = await setup().operation(input);
    expect(written.todo.doneWhen).toBe('File /synthetic/new exists.');
    expect(written.records).toEqual([regenerated]);
  });

  test.each([
    { startedAt: null, state: 'todo' },
    { startedAt: 3, state: 'doing' },
  ] as const)('only the planner copy reopens a done todo as $state', async (row) => {
    const done = { state: 'done', startedAt: row.startedAt, finishedAt: 4 } as const;
    const planned = await setup(done).planner({ kind: 'edit', check: evidence('new') });
    expect(planned.patch).toMatchObject({ state: row.state, finishedAt: null, reason: null });
    const written = await setup(done).operation({ check: evidence('new') });
    expect(written.todo).toMatchObject({ state: 'done', finishedAt: 4 });
  });

  test('the planner copy keeps a done todo done when the check is the same', async () => {
    const planned = await setup({ state: 'done', finishedAt: 4 }).planner({
      kind: 'edit',
      check: evidence('old'),
    });
    expect(planned.patch?.state).toBeUndefined();
  });

  test.each([
    ['without a new check', {}],
    ['with a new check', { check: evidence('new') }],
  ])('both copies name the URLs they cannot add %s', async (_label, extra) => {
    const planned = await setup().planner({ kind: 'edit', addUrls: urls, ...extra });
    expect(planned.records).toEqual([unsupported]);
    const written = await setup().operation({ addUrls: urls, ...extra });
    expect(written.records).toEqual([unsupported]);
  });
});
