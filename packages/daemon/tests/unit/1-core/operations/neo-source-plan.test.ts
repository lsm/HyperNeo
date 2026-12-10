import { approveMatter } from '../../helpers/approved-matter.ts';
import { withTodoOperationWork } from '../../helpers/todo-work.ts';
import { describe, expect, test } from 'bun:test';
import type { NeoConversationAsk } from '@hyperneo/shared/types/neo-conversation-ask';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import {
  createNeoTodoOperations,
  type NeoTodoControls,
} from '../../../../src/lib/neo/todo-operations.ts';
import type { NeoInputReads } from '../../../../src/lib/neo/input-matter.ts';
import { wireNeoTodoMutations } from '../../../../src/lib/neo/todo-mutation-operation.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { createTodoCheckPacks } from '../../helpers/todo-check-packs.ts';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';

const conversationId = 'c1a5d1de-49a4-4f0e-9a3f-2f6f2a0d8f11';
const session = `neo:${conversationId}`;
const owner: OperationCaller = {
  source: 'mcp',
  sessionId: session,
  role: 'neo',
};
type Result = { ok: true; todo: { id: string; askId: string } } | { ok: false; reason: string };

function setup() {
  const db = new Database(':memory:');
  createTables(db);
  runMigrations(db, () => {});
  const store = new NeoAskTodoRepository(db);
  const inputs = new Map<string, NeoConversationAsk>();
  const human = (words: string) => {
    const id = crypto.randomUUID();
    inputs.set(id, {
      conversationId,
      requestId: id,
      askOrigin: { sessionId: session, messageId: id },
      content: words,
      sequence: inputs.size + 1,
      createdAt: new Date(0).toISOString(),
    });
    return id;
  };
  const reads: NeoInputReads = {
    input: (_caller, id) => inputs.get(id) ?? null,
    publication: () => null,
  };
  const packs = createTodoCheckPacks(db);
  const controls = {
    resolveTarget: async (ref) => ({ value: ref }),
    advance: async () => {},
  } as NeoTodoControls;
  const gateway = gatewayFor(db);
  const ops = wireNeoTodoMutations(
    (writeHold) =>
      createNeoTodoOperations(
        store,
        new NeoTodoSessionRepository(db),
        controls,
        () => packs,
        () => null,
        undefined,
        reads,
        writeHold
      ),
    {
      gateway,
      write: gateway.run.bind(gateway),
      userFolder: '/users/me/Results',
      packs: () => packs,
      artifact: () => null,
      stop: async () => null,
      resolveTarget: async (ref) => ({ value: ref }),
      advance: async () => {},
      changed: () => {},
      project: async (todos) => [...todos],
    }
  );
  const op = (name: string) => ops.find((entry) => entry.name === name)!;
  const call = async (name: string, input: Record<string, unknown>) =>
    (await op(name).execute(
      op(name).inputSchema.parse(withTodoOperationWork(name, input)),
      owner
    )) as Result;
  const add = (input: Record<string, unknown>) =>
    call('neo.todo.add', {
      title: `Step ${crypto.randomUUID().slice(0, 4)}`,
      instruction: 'Do the step.',
      check: {
        pack: 'core',
        kind: 'human_confirmed',
        params: { questionId: 'q' },
      },
      after: [],
      ...input,
    });
  const id = (result: Result) => {
    if (!result.ok) throw new Error(result.reason);
    return result.todo.id;
  };
  return { db, store, human, add, call, id, op };
}

describe('an ask that carries out a source plan', () => {
  test('neo.todo.add without plan is refused by the schema', () => {
    const f = setup();
    expect(() =>
      f.op('neo.todo.add').inputSchema.parse({
        title: 'Lane',
        instruction: 'Do the lane.',
        check: {
          pack: 'core',
          kind: 'human_confirmed',
          params: { questionId: 'q' },
        },
        after: [],
        askId: 'ask',
      })
    ).toThrow();
    f.db.close();
  });

  test('a new ask opened by input must state its source plan, and an existing one keeps it', async () => {
    const f = setup();
    const missing = await f.add({
      input: f.human('Carry out the plan'),
      plan: true,
    });
    expect(missing).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^source_plan_required:/),
    });

    const input = f.human('Carry out docs/plan.md');
    const plan = await f.add({
      input,
      plan: true,
      sourcePlan: 'https://example.test/plan',
    });
    const askId = plan.ok ? plan.todo.askId : '';
    expect(f.store.getMatter(askId)?.sourcePlan).toBe('https://example.test/plan');
    expect(await f.add({ input, plan: false, sourcePlan: null })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^source_plan_fixed:/),
    });

    const none = await f.add({
      input: f.human('Fix the typo'),
      plan: false,
      sourcePlan: null,
    });
    expect(none.ok && f.store.getMatter(none.todo.askId)?.sourcePlan).toBeNull();
    f.db.close();
  });

  test('every lane waits on the plan todo itself, on add, after edit and removal', async () => {
    const f = setup();
    const input = f.human('Carry out the outside plan');
    const first = await f.add({
      input,
      plan: false,
      sourcePlan: 'https://example.test/plan',
    });
    expect(first).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^plan_todo_missing:/),
    });
    const { id: askId } = approveMatter(f.store, f.store.listOpenMatters()[0]);

    const plan = f.id(await f.add({ askId, plan: true }));
    expect(await f.add({ askId, plan: false, after: [] })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^plan_todo_missing:/),
    });
    const a = f.id(await f.add({ askId, plan: false, after: [plan] }));
    expect(await f.add({ askId, plan: false, after: [a] })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^plan_todo_missing:/),
    });
    const b = f.id(await f.add({ askId, plan: false, after: [plan, a] }));

    for (const after of [[a], []])
      expect(await f.call('neo.todo.edit', { todoId: b, after })).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/^plan_todo_missing:/),
      });
    expect(f.store.getTodo(b)?.dependsOn).toEqual([plan, a]);
    expect(
      await f.call('neo.todo.remove', {
        todoId: plan,
        reason: 'Not needed',
        dependents: 'continue',
      })
    ).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^plan_todo_missing:/),
    });
    expect(f.store.getTodo(plan)?.state).not.toBe('removed');
    f.db.close();
  });

  test('an ask with no source plan takes lanes in any order', async () => {
    const f = setup();
    const first = await f.add({
      input: f.human('Two chores'),
      plan: false,
      sourcePlan: null,
    });
    const askId = f.id(first) && f.store.listOpenMatters()[0].id;
    approveMatter(f.store, f.store.getMatter(askId)!);
    expect((await f.add({ askId, plan: false, after: [] })).ok).toBe(true);
    f.db.close();
  });
});
