import { describe, expect, test } from 'bun:test';
import type { WorkRef } from '../../../../src/lib/drivers/types.ts';
import { readDriverOutcome } from '../../../../src/lib/neo/driver-work.ts';
import type { NeoService } from '../../../../src/lib/neo/service.ts';
import { readNeoTodoAccounts } from '../../../../src/lib/neo/todo-accounts-operation.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { WorkDeliveryInputRepository } from '../../../../src/storage/repositories/work-delivery-input-repository.ts';
import { recordWorkerStarted } from '../../../../src/storage/repositories/work-started-sessions-worker.ts';
import { WorkTurnRepository } from '../../../../src/storage/repositories/work-turn-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const desktop = { adapter: 'claude-desktop', id: 'desk' };
const code = { adapter: 'claude-code', id: 'code' };
const codex = { adapter: 'codex-desktop', id: 'cdx' };
const hyperneo = { adapter: 'hyperneo', id: 'hn' };
const local = { source: 'rpc', principal: 'local' } as const;
const service = { installedPacks: () => [] } as unknown as NeoService;

type Account = { todoId: string; turns: { id: string }[] };
type Accounts = {
  rows: Account[];
  unattributedByAdapter: Record<string, { total: number; withoutTodo: number }>;
};

function setup(finishedAt = 500) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const store = new NeoAskTodoRepository(db);
  store.openMatter({
    id: 'ask',
    projectId: null,
    sessionId: 'neo',
    originMessageId: null,
    title: 'ask',
    request: 'ask',
    createdAt: 1,
  });
  for (const id of ['a', 'b'])
    store.addTodo(
      id,
      'ask',
      { title: id, doneWhen: 'Observed', check: null, instruction: 'Go', named: null },
      1
    );
  const inputs = new WorkDeliveryInputRepository(db);
  const turns = new WorkTurnRepository(db);
  return {
    db,
    send: async (todoId: string, ref: WorkRef, inputId: string) => {
      const target = { verb: 'send', ref };
      const id = await inputs.accept(todoId, 'neo', target as never, 'work', 2);
      await inputs.recordOutcome(
        id,
        readDriverOutcome(target as never, {
          kind: 'completed',
          value: { ok: true, value: { delivered: true, receipt: { executionId: 'w', inputId } } },
        }) as never,
        3
      );
    },
    turn: (ref: WorkRef, id: string, endedAt: number, inputs: string[] = [], seq = endedAt) =>
      turns.record(ref, [
        {
          id,
          startedAt: endedAt - 1,
          endedAt,
          ended: 'completed',
          inputs,
          urls: [],
          finalUrls: [],
          complete: true,
          cursor: JSON.stringify({ seq, consumed: 0, at: endedAt }),
        },
      ]),
    finish: () => {
      for (const id of ['a', 'b'])
        store.updateTodo(store.getTodo(id)!, { state: 'done', finishedAt }, finishedAt);
    },
    read: async (since = 0, until = 1000) => {
      const result = (await readNeoTodoAccounts(
        { since, until },
        local,
        service,
        gatewayFor(db)
      )) as Accounts;
      return {
        turns: Object.fromEntries(
          result.rows.map(({ todoId, turns }) => [todoId, turns.map(({ id }) => id)])
        ),
        unattributed: result.unattributedByAdapter,
      };
    },
  };
}

describe('an unkeyed Claude turn continues the previous turn of its worker', () => {
  test('an unkeyed Claude Desktop turn after a keyed one takes its todo, and so does a run of them', async () => {
    const h = setup();
    await h.send('a', desktop, 'in-a');
    await h.turn(desktop, 'b-next', 10, [], 2);
    await h.turn(desktop, 'z-keyed', 10, ['in-a'], 1);
    await h.turn(desktop, 'reminder', 20);
    await h.turn(desktop, 'human', 30);
    h.finish();
    const read = await h.read();
    expect(read.turns.a).toEqual(['z-keyed', 'b-next', 'reminder', 'human']);
    expect(read.unattributed['claude-desktop']).toMatchObject({ total: 4, withoutTodo: 0 });
  });

  test('a keyed turn is never overridden by the previous one', async () => {
    const h = setup();
    await h.send('a', desktop, 'in-a');
    await h.send('b', desktop, 'in-b');
    await h.turn(desktop, 't1', 10, ['in-a']);
    await h.turn(desktop, 't2', 20);
    await h.turn(desktop, 't3', 30, ['in-b']);
    await h.turn(desktop, 't4', 40);
    h.finish();
    expect((await h.read()).turns).toEqual({ a: ['t1', 't2'], b: ['t3', 't4'] });
  });

  test('a turn after an ambiguous one has none, until a keyed turn', async () => {
    const h = setup();
    await h.send('a', desktop, 'in-a');
    await h.send('b', desktop, 'in-b');
    await h.turn(desktop, 't1', 10, ['in-a', 'in-b']);
    await h.turn(desktop, 't2', 20);
    await h.turn(desktop, 't3', 30, ['in-a']);
    await h.turn(desktop, 't4', 40);
    h.finish();
    const read = await h.read();
    expect(read.turns).toEqual({ a: ['t3', 't4'], b: [] });
    expect(read.unattributed['claude-desktop']).toMatchObject({ total: 4, withoutTodo: 2 });
  });

  test("a worker's first turn has no todo, or the starter's todo when it was started for one", async () => {
    const h = setup();
    await h.send('a', desktop, 'in-a');
    await h.turn(desktop, 'first', 5);
    await h.turn(desktop, 'keyed', 10, ['in-a']);
    recordWorkerStarted(h.db, code, {
      startedBy: 'neo',
      todoId: 'b',
      machine: 'mini',
      harness: code.adapter,
    });
    await h.turn(code, 'opening', 5);
    await h.turn(code, 'next', 10);
    h.finish();
    const read = await h.read();
    expect(read.turns).toEqual({ a: ['keyed'], b: ['opening', 'next'] });
    expect(read.unattributed['claude-desktop']).toMatchObject({ total: 2, withoutTodo: 1 });
  });

  test('a predecessor just before the window gives the same todo as a wider window', async () => {
    const h = setup(15);
    await h.send('a', desktop, 'in-a');
    await h.turn(desktop, 'keyed', 10, ['in-a']);
    await h.turn(desktop, 'later', 30);
    h.finish();
    expect((await h.read()).turns.a).toEqual(['keyed', 'later']);
    const narrow = await h.read(20);
    expect(narrow.turns).toEqual({});
    expect(narrow.unattributed['claude-desktop']).toMatchObject({ total: 1, withoutTodo: 0 });
  });

  test('Codex and HyperNeo turns keep only their keyed turns', async () => {
    const h = setup();
    for (const ref of [codex, hyperneo]) {
      await h.send('a', ref, `in-${ref.id}`);
      await h.turn(ref, `${ref.id}-keyed`, 10, [`in-${ref.id}`]);
      await h.turn(ref, `${ref.id}-next`, 20, ['typed-by-hand']);
    }
    h.finish();
    const read = await h.read();
    expect(read.turns.a).toEqual(['cdx-keyed', 'hn-keyed']);
    expect(read.unattributed['codex-desktop']).toMatchObject({ total: 2, withoutTodo: 1 });
    expect(read.unattributed.hyperneo).toMatchObject({ total: 2, withoutTodo: 1 });
  });

  test('a Codex turn with no input continues the previous turn, and one with an input does not', async () => {
    const h = setup();
    await h.send('a', codex, 'in-a');
    await h.turn(codex, 'keyed', 10, ['in-a']);
    await h.turn(codex, 'compaction', 20);
    await h.turn(codex, 'typed', 30, ['typed-by-hand']);
    await h.turn(codex, 'compaction-after-typed', 40);
    await h.turn(codex, 'keyed-again', 50, ['in-a']);
    await h.turn(codex, 'compaction-again', 60);
    h.finish();
    const read = await h.read();
    expect(read.turns.a).toEqual(['keyed', 'compaction', 'keyed-again', 'compaction-again']);
    expect(read.unattributed['codex-desktop']).toMatchObject({ total: 6, withoutTodo: 2 });
  });

  test('a Codex compaction before the window gives the same todo as a wider window', async () => {
    const h = setup(15);
    await h.send('a', codex, 'in-a');
    await h.turn(codex, 'keyed', 10, ['in-a']);
    await h.turn(codex, 'compaction', 30);
    h.finish();
    expect((await h.read()).turns.a).toEqual(['keyed', 'compaction']);
    expect((await h.read(20)).unattributed['codex-desktop']).toMatchObject({
      total: 1,
      withoutTodo: 0,
    });
  });
});
