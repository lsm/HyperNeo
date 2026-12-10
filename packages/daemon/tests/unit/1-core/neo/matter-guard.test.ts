import { beforeEach, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { createNeoMatterGuard, helperHolder } from '../../../../src/lib/neo/matter-guard.ts';
import { createNeoMatterHolds } from '../../../../src/lib/neo/matter-holds.ts';
import { createDiscoveryOperations } from '../../../../src/lib/operations/discovery.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import { SendMessageInputSchema } from '../../../../src/lib/messaging/message-send.ts';
import { createMessageStatusOperation } from '../../../../src/lib/messaging/message-status.ts';
import {
  createOperationRegistry,
  defineOperation,
  type OperationCaller,
  type OperationRegistry,
} from '../../../../src/lib/operations/registry.ts';

const HELPER = 'neo:clone:one';
const neo = (): OperationCaller => ({ source: 'mcp', role: 'neo', sessionId: 'neo:main' });
const helper = (): OperationCaller => ({ ...neo(), cloneSessionId: HELPER });
const nightly = (): OperationCaller => ({ ...neo(), cloneSessionId: 'neo:nightly:one' });
const human = (): OperationCaller => ({ source: 'rpc', principal: 'local' });
const daemon = (): OperationCaller => ({ source: 'internal', role: 'neo', sessionId: 'neo:main' });

const refused = {
  kind: 'failed',
  code: 'forbidden',
  message: expect.stringContaining('Neo has taken this back'),
};
const ok = { kind: 'completed', value: 'ok' };

describe('the matter lock on operations', () => {
  let holds: ReturnType<typeof createNeoMatterHolds>;
  let registry: OperationRegistry;
  let ran: string[];
  let during: (name: string, caller: OperationCaller) => Promise<unknown>;
  const call = (caller: OperationCaller, name: string, input: unknown = {}) =>
    invokeOperation(registry, name, input, caller);

  beforeEach(() => {
    holds = createNeoMatterHolds(() => Date.UTC(2026, 11, 10, 3));
    ran = [];
    during = async () => {};
    const operation = (name: string, safetyClass: 'read' | 'mutate' | null = 'mutate') =>
      defineOperation({
        name,
        description: name,
        inputSchema: z.looseObject({}),
        resultSchema: z.string(),
        ...(safetyClass && { policy: { safetyClass } }),
        execute: async (_input, caller) => {
          ran.push(name);
          await during(name, caller);
          return 'ok';
        },
      });
    const todos: Record<string, string> = { fix: 'login', ship: 'login', pick: 'chart' };
    registry = {
      ...createOperationRegistry([
        operation('neo.todo.read', 'read'),
        operation('neo.todo.continue'),
        operation('neo.todo.edit'),
        operation('neo.todo.add'),
        operation('neo.todo.remove'),
        operation('neo.question.ask'),
        operation('neo.question.answer'),
        operation('neo.matter.outcome'),
        operation('neo.matter.settle'),
        operation('work.send'),
        operation('work.status', 'read'),
        defineOperation({
          name: 'message.send',
          description: 'message.send',
          inputSchema: SendMessageInputSchema,
          resultSchema: z.string(),
          execute: async () => 'ok',
        }),
        ...createDiscoveryOperations(() => registry),
        createMessageStatusOperation({
          readSendStatus: () => 'consumed',
          readMailboxAdmission: () => null,
          readDeliveryError: () => null,
        }),
      ]),
      guard: createNeoMatterGuard(holds, {
        todo: async (id) => todos[id],
        question: async (id) => (id === 'card' ? 'login' : undefined),
        input: async (_session, id) => (id === 'human-1' ? 'login' : undefined),
        worker: async ({ adapter, id }) =>
          adapter === 'hyperneo' && id === 'worker-1' ? 'login' : undefined,
      }),
    };
  });

  test("the helper changes only matters it was given, until Neo's change takes one back", async () => {
    holds.give(HELPER, ['login']);
    expect(await call(helper(), 'neo.todo.continue', { todoId: 'fix' })).toEqual(ok);
    expect(await call(helper(), 'neo.todo.continue', { todoId: 'pick' })).toEqual(refused);
    expect(await call(neo(), 'neo.todo.edit', { todoId: 'ship' })).toEqual(ok);
    expect(await call(helper(), 'neo.todo.continue', { todoId: 'fix' })).toEqual(refused);
    expect(ran).toEqual(['neo.todo.continue', 'neo.todo.edit']);
  });

  test('a helper change that names no matter is refused', async () => {
    holds.give(HELPER, ['login']);
    expect(await call(helper(), 'neo.question.ask')).toEqual(refused);
    expect(ran).toEqual([]);
  });

  test.each([
    ['neo.matter.settle', { matterId: 'login' }],
    ['neo.todo.add', { askId: 'login' }],
    ['neo.todo.add', { input: 'human-1' }],
    ['neo.todo.add', { after: ['gone', 'fix'] }],
    ['work.send', { todoId: 'fix', ref: { adapter: 'codex-desktop', id: 'x' } }],
    ['work.send', { notice: true, ref: { adapter: 'hyperneo', id: 'worker-1' } }],
    ['message.send', { to: 'worker-1', text: 'Stop there.' }],
    [
      'message.send',
      {
        sessionId: 'worker-1',
        message: {
          type: 'user',
          message: { content: 'Stop there.' },
          parent_tool_use_id: null,
        },
      },
    ],
  ])("Neo's %s %j takes the matter back from the helper", async (name, input) => {
    holds.give(HELPER, ['login']);
    expect(await call(neo(), name, input)).toEqual(ok);
    expect(holds.holder('login')?.by).toBe('neo');
  });

  test('a human answer to a card ends the hold', async () => {
    holds.give(HELPER, ['login']);
    expect(await call(human(), 'neo.question.answer', { questionId: 'card' })).toEqual(ok);
    expect(holds.holder('login')).toBeUndefined();
  });

  test('the nightly review ends a hold but leaves none of its own', async () => {
    holds.give(HELPER, ['login']);
    await call(nightly(), 'neo.todo.edit', { todoId: 'fix' });
    expect(holds.holder('login')).toBeUndefined();
    await call(nightly(), 'neo.todo.read', { todoId: 'fix' });
    expect(holds.holder('login')).toBeUndefined();
  });

  test('a matter Neo reads is not given to the helper until its turn ends', async () => {
    await call(neo(), 'neo.todo.read', { todoId: 'fix' });
    expect(holds.give(HELPER, ['login'])).toEqual([]);
    holds.endNeoTurn();
    expect(holds.give(HELPER, ['login'])).toEqual(['login']);
    await call(neo(), 'work.status', { ref: { adapter: 'hyperneo', id: 'worker-1' } });
    expect(holds.holder('login')?.by).toBe('helper');
  });

  test("a call the daemon makes inside the helper's own change neither waits nor takes the matter", async () => {
    holds.give(HELPER, ['login']);
    during = async (name) => {
      if (name === 'neo.todo.continue')
        expect(await call(daemon(), 'work.send', { todoId: 'fix' })).toEqual(ok);
    };
    expect(await call(helper(), 'neo.todo.continue', { todoId: 'fix' })).toEqual(ok);
    expect(ran).toEqual(['neo.todo.continue', 'work.send']);
    expect(holds.holder('login')?.by).toBe('helper');
  });

  test('a call made inside a change for the same caller does not wait for that change', async () => {
    during = async (name, caller) => {
      if (name === 'work.send')
        expect(await call(caller, 'neo.question.ask', { askId: 'login' })).toEqual(ok);
    };
    expect(await call(neo(), 'work.send', { todoId: 'fix' })).toEqual(ok);
    expect(ran).toEqual(['work.send', 'neo.question.ask']);
  });

  test("Neo's change waits for a helper change already running", async () => {
    holds.give(HELPER, ['login']);
    let finish!: () => void;
    during = (name) =>
      name === 'neo.todo.continue'
        ? new Promise<void>((resolve) => {
            finish = resolve;
          })
        : Promise.resolve();
    const first = call(helper(), 'neo.todo.continue', { todoId: 'fix' });
    await vi.waitFor(() => expect(ran).toEqual(['neo.todo.continue']));
    const second = call(neo(), 'neo.todo.edit', { todoId: 'fix' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ran).toEqual(['neo.todo.continue']);
    finish();
    expect(await first).toEqual(ok);
    expect(await second).toEqual(ok);
    expect(ran).toEqual(['neo.todo.continue', 'neo.todo.edit']);
  });

  test('the helper may read and use its few operations, and nothing else', async () => {
    holds.give(HELPER, ['login']);
    for (const name of [
      'neo.todo.read',
      'work.status',
      'neo.todo.continue',
      'neo.todo.remove',
      'neo.question.ask',
      'neo.matter.outcome',
    ])
      expect(await call(helper(), name, { todoId: 'fix' })).toEqual(ok);
    for (const name of [
      'neo.todo.add',
      'neo.todo.edit',
      'neo.matter.settle',
      'work.send',
      'message.send',
    ])
      expect(await call(helper(), name, { todoId: 'fix' })).toMatchObject({
        kind: 'failed',
        code: 'forbidden',
        message: expect.stringContaining('not available'),
      });
    expect(await call(neo(), 'neo.todo.add', { askId: 'chart' })).toEqual(ok);
    expect(await call(nightly(), 'neo.todo.add', { askId: 'chart' })).toEqual(ok);
  });

  test('the helper may look operations up, which names no matter', async () => {
    expect(await call(helper(), 'operations.list', { query: 'todo continue' })).toMatchObject({
      kind: 'completed',
    });
    expect(
      await call(helper(), 'operations.describe', { name: 'neo.todo.continue' })
    ).toMatchObject({ kind: 'completed', value: { name: 'neo.todo.continue' } });
  });

  test("Neo checking where its message to a worker is leaves the helper's hold", async () => {
    holds.give(HELPER, ['login']);
    expect(
      await call(neo(), 'message.status', { sessionId: 'worker-1', messageId: 'sent' })
    ).toEqual({ kind: 'completed', value: { status: 'delivered' } });
    expect(holds.holder('login')?.by).toBe('helper');
  });

  test('a read says since when the helper has the matter, but not to the helper itself', () => {
    holds.give(HELPER, ['login']);
    expect(helperHolder(holds, 'login', neo())).toEqual({
      heldBy: 'The helper has had this since 2026-12-10T03:00:00.000Z.',
    });
    expect(helperHolder(holds, 'login', helper())).toEqual({});
    holds.read('chart');
    expect(helperHolder(holds, 'chart', neo())).toEqual({});
  });
});
