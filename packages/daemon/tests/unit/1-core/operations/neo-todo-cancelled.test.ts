import { approveMatter } from '../../helpers/approved-matter.ts';
import { stepCardDraft } from '../../helpers/step-card.ts';
import { withTodoOperationWork } from '../../helpers/todo-work.ts';
import { describe, expect, test } from 'bun:test';
import { historicalAsk } from '../../helpers/accepted-ask.ts';
import { requireAcceptedAsk } from '../../../../src/lib/neo/proposal.ts';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { createNeoMatterRecordOperations } from '../../../../src/lib/neo/matter-record-operations.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { createNeoTodoOperations } from '../../../../src/lib/neo/todo-operations.ts';
import { wireNeoTodoMutations } from '../../../../src/lib/neo/todo-mutation-operation.ts';
import { createNeoTodoRunner } from '../../../../src/lib/neo/todo-runner.ts';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import {
  createTodoCheckPacks,
  existingTodoTarget,
  pendingTodoCheck,
} from '../../helpers/todo-check-packs.ts';

const caller: OperationCaller = { source: 'mcp', sessionId: 'synthetic-neo', role: 'neo' };

function setup() {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  createCodingPackTables(db);
  const store = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  const packs = createTodoCheckPacks(db);
  const sent: Record<string, unknown>[] = [];
  const told: { todo: string; note: string; key?: string }[] = [];
  const runner = createNeoTodoRunner({
    limits: () => ({ running: 99, perGroup: 99 }),
    write: gatewayFor(db).run.bind(gatewayFor(db)),
    store,
    sessions,
    packs: () => packs,
    tell: async () => {},
    attend: async (event) => {
      told.push({ todo: event.subject.id, note: String(event.facts.text) });
    },
    changed: () => {},
    invoke: async (_caller, name, input) => {
      if (name === 'work.folder.status')
        return { kind: 'completed', value: { ok: true, value: { state: 'clean' } } };
      if (name === 'work.send') {
        sent.push(input);
        return {
          kind: 'completed',
          value: {
            ok: true,
            value: { delivered: true, receipt: { executionId: 'w', inputId: crypto.randomUUID() } },
          },
        };
      }
      return {
        kind: 'completed',
        value: {
          ok: true,
          value: { ref: { adapter: 'hyperneo', id: 'w' }, status: 'done', lastActivityAt: 0 },
        },
      };
    },
  });
  const controls = { ...runner, resolveTarget: existingTodoTarget };
  const gateway = gatewayFor(db);
  const operations = [
    ...wireNeoTodoMutations(
      (writeHold) =>
        createNeoTodoOperations(
          store,
          sessions,
          controls,
          () => packs,
          () => null,
          undefined,
          undefined,
          writeHold
        ),
      {
        gateway,
        write: gateway.run.bind(gateway),
        packs: () => packs,
        artifact: () => null,
        stop: async () => null,
        resolveTarget: existingTodoTarget,
        advance: () => runner.advance(),
        changed: () => {},
        project: async (todos) => [...todos],
      }
    ),
    ...createNeoMatterRecordOperations(
      store,
      sessions,
      controls,
      () => null,
      (id) => id === caller.sessionId,
      () => [],
      () => packs,
      undefined,
      undefined,
      { gateway: gatewayFor(db), changed: () => {} }
    ),
  ];
  const invoke = async (name: string, input: unknown) => {
    if (name === 'neo.matter.propose')
      historicalAsk(store, 'synthetic-neo', (input as { title: string }).title);
    const op = operations.find((candidate) => candidate.name === name)!;
    return (await op.execute(op.inputSchema.parse(withTodoOperationWork(name, input)), caller)) as {
      ok: boolean;
      reason?: string;
      todo: NeoTodo;
      todos: (Omit<NeoTodo, 'askId'> & { matterId: string })[];
    };
  };
  const step = (title: string, after: (string | number)[] = []) => ({
    check: pendingTodoCheck,
    title,
    instruction: `Do ${title}.`,
    doneWhen: 'Result verified',
    plan: false,
    after,
  });
  const target = { verb: 'send' as const, ref: { adapter: 'hyperneo', id: 'w' } };
  const work = { target, instruction: 'Perform the approved step.' };
  return {
    db,
    store,
    sessions,
    operations,
    invoke,
    step,
    runner,
    sent,
    told,
    target,
    work,
  };
}

const complete = (runner: ReturnType<typeof createNeoTodoRunner>, todo: NeoTodo) =>
  runner.recompute(todo, {}, Date.now(), { state: 'done', evidence: 'Completed.' });

const asked = (store: NeoAskTodoRepository, todo: Pick<NeoTodo, 'id'>) =>
  store
    .listQuestions(store.getTodo(todo.id)!.askId)
    .find((q) => q.state === 'open' && q.todos.includes(todo.id));

const decide = (
  invoke: (name: string, input: unknown) => Promise<unknown>,
  store: NeoAskTodoRepository,
  todo: Pick<NeoTodo, 'id'>,
  answer: 'Continue' | 'Remove these'
) => {
  const current = store.getTodo(todo.id)!;
  const family = store.listFamilyTodos(current.askId);
  return answer === 'Continue'
    ? invoke('neo.todo.edit', {
        todoId: todo.id,
        after: (current.dependsOn ?? []).filter(
          (id) => family.find((item) => item.id === id)?.state !== 'removed'
        ),
      })
    : invoke('neo.todo.remove', {
        todoId: todo.id,
        reason: 'Its prerequisite was removed.',
        dependents: 'remove',
      });
};

describe('cancelled prerequisites', () => {
  test.each(['remove', 'replacement'])(
    'a selected candidate is checked again after prerequisite %s',
    async (mode) => {
      const { db, store, sessions, invoke, step, runner, sent, work } = setup();
      try {
        const {
          todos: [a, b, replacement],
        } = await invoke('neo.matter.propose', {
          sourcePlan: null,
          title: 'Claim cancellation',
          request: 'Finish A before B.',
          todos: [step('A', []), { ...step('B', [0]), ...work }, step('Replacement', [])],
        });
        store.updateTodo(store.getTodo(a.id)!, { state: 'done' }, Date.now());
        const candidate = sessions.queueFacts().candidates.find((item) => item.id === b.id);
        expect(candidate).toBeDefined();
        expect(
          await invoke('neo.todo.remove', {
            todoId: a.id,
            reason: 'Cancelled before the claim.',
            ...(mode === 'replacement' ? { replacedBy: replacement.id } : {}),
          })
        ).toMatchObject({ ok: true });
        expect(await runner.start(candidate!.id)).toMatchObject({ ok: false });
        expect(store.getTodo(b.id)?.startedAt).toBeNull();
        expect(sent).toHaveLength(0);
        if (mode === 'replacement') {
          expect(asked(store, b)).toBeUndefined();
          expect(store.getTodo(b.id)).toMatchObject({ state: 'todo', dependsOn: [replacement.id] });
          await complete(runner, store.getTodo(replacement.id)!);
        } else await decide(invoke, store, b, 'Continue');
        await runner.refresh(() => {});
        expect(store.getTodo(b.id)?.state).toBe('doing');
        await runner.advance();
        expect(sent).toHaveLength(1);
      } finally {
        db.close();
      }
    }
  );

  test.each([
    'explicit',
    'approved',
    'middle',
    'replacement',
    'cycle-replacement',
    'decline',
    'held',
    'failed',
    'failed-after-cancel',
  ])('a cancelled prerequisite waits for one decision: %s', async (mode) => {
    const { db, store, invoke, step, runner, sent, told, work } = setup();
    try {
      const opened = await invoke('neo.matter.propose', {
        sourcePlan: null,
        title: 'Cancelled prerequisite',
        request: 'Complete A, B, then C.',
        todos: [
          { ...step('A', []), ...(mode.startsWith('approved') ? work : {}) },
          { ...step('B', [0]), ...work },
          { ...step('C', [1]), ...work },
          { ...step('Replacement', []), ...(mode.startsWith('replacement') ? work : {}) },
        ],
      });
      const [a, b, c, replacement] = opened.todos;
      if (mode.startsWith('approved')) await complete(runner, store.getTodo(a.id)!);
      const middle = mode.startsWith('approved') || mode.startsWith('middle');
      const cancelled = middle ? b : a;
      const dependent = middle ? c : b;
      const before = sent.length;
      if (mode === 'failed')
        store.updateTodo(
          store.getTodo(dependent.id)!,
          { state: 'blocked', blockedBy: 'failure', blockedReason: 'Synthetic check failed.' },
          Date.now()
        );
      if (mode === 'held') {
        const held = store.getTodo(dependent.id)!;
        store.askQuestion(
          'hold',
          held.askId,
          { ...stepCardDraft([held]), text: 'Human said wait.', todoId: held.id },
          Date.now()
        );
      }
      expect(
        await invoke('neo.todo.remove', {
          todoId: cancelled.id,
          reason: 'Cancelled by the human.',
          ...(mode.startsWith('replacement')
            ? { replacedBy: replacement.id }
            : mode === 'cycle-replacement'
              ? { replacedBy: b.id }
              : {}),
        })
      ).toMatchObject({ ok: true });
      if (mode === 'failed-after-cancel')
        store.updateTodo(
          store.getTodo(dependent.id)!,
          { state: 'blocked', blockedBy: 'failure', blockedReason: 'Synthetic check failed.' },
          Date.now()
        );
      if (mode.startsWith('failed')) {
        await runner.refresh(() => {});
        expect(store.getTodo(dependent.id)).toMatchObject({
          state: 'blocked',
          blockedBy: 'failure',
          blockedReason: 'Synthetic check failed.',
        });
        expect(sent).toHaveLength(before);
        return;
      }
      if (mode === 'held') {
        const hold = store
          .listQuestions(dependent.matterId)
          .find((q) => q.state === 'open' && q.id === 'hold');
        expect(hold).toMatchObject({ todos: [dependent.id] });
        store.answerQuestion(hold!, 'Go on', 'button', Date.now());
      }
      await runner.refresh(() => {});
      await runner.refresh(() => {});
      expect(sent).toHaveLength(before);
      const notes = told.filter((item) => item.todo === dependent.id);
      if (mode === 'replacement') {
        expect(notes).toHaveLength(0);
        expect(asked(store, dependent)).toBeUndefined();
        expect(store.getTodo(dependent.id)).toMatchObject({
          state: 'todo',
          dependsOn: [replacement.id],
        });
        await complete(runner, store.getTodo(replacement.id)!);
      } else {
        expect(notes.filter(({ note }) => note.includes('was cancelled'))).toEqual([]);
        expect(asked(store, dependent)).toBeUndefined();
        expect(store.getTodo(dependent.id)).toMatchObject({
          state: 'todo',
          dependsOn: [cancelled.id],
        });
        expect(
          await decide(invoke, store, dependent, mode === 'decline' ? 'Remove these' : 'Continue')
        ).toMatchObject({ ok: true });
      }
      await runner.refresh(() => {});
      if (mode === 'decline') {
        expect(store.getTodo(dependent.id)?.state).toBe('removed');
        expect(store.getTodo(c.id)?.state).toBe('removed');
        expect(sent).toHaveLength(before);
        return;
      }
      expect(store.getTodo(dependent.id)?.state).toBe('doing');
      expect(sent).toHaveLength(before + 1);
      if (dependent.id === b.id) {
        expect(store.getTodo(c.id)?.state).not.toBe('doing');
        await complete(runner, store.getTodo(b.id)!);
        expect(store.getTodo(c.id)?.state).toBe('doing');
      }
      await runner.refresh(() => {});
    } finally {
      db.close();
    }
  });

  test('neo.todo.proceed is no longer an operation', () => {
    const { db, operations } = setup();
    try {
      expect(operations.map(({ name }) => name)).not.toContain('neo.todo.proceed');
    } finally {
      db.close();
    }
  });

  test('a removed step cannot make an edit look like a cycle', async () => {
    const { db, invoke, step } = setup();
    try {
      const opened = await invoke('neo.matter.propose', {
        sourcePlan: null,
        title: 'No false cycle',
        request: 'T, R, then X.',
        todos: [step('T', []), step('R', [0]), step('X', [1])],
      });
      const [t, r, x] = opened.todos;
      await invoke('neo.todo.remove', { todoId: r.id, reason: 'Cancelled by the human.' });
      expect(await invoke('neo.todo.edit', { todoId: t.id, after: [x.id] })).toMatchObject({
        ok: true,
      });
    } finally {
      db.close();
    }
  });

  test.each([
    ['work', 'yes'],
    ['work', 'no'],
    ['check-only', 'yes'],
    ['check-only', 'no'],
  ] as const)('a check-blocked %s step waits for Neo’s decision: %s', async (kind, answer) => {
    const { db, store, invoke, step, runner, sent, told, work } = setup();
    try {
      const opened = await invoke('neo.matter.propose', {
        sourcePlan: null,
        title: 'Check blocked',
        request: 'A, then D.',
        todos: [
          step('A', []),
          { ...step('D', [0]), ...(kind === 'work' ? work : {}), start: kind === 'work' },
        ],
      });
      const [a, d] = opened.todos;
      store.updateTodo(store.getTodo(d.id)!, { approvedAt: 1 }, 1);
      store.updateTodo(
        store.getTodo(d.id)!,
        { state: 'blocked', blockedBy: 'check', blockedReason: 'Check is not met.' },
        1
      );
      await invoke('neo.todo.remove', { todoId: a.id, reason: 'Cancelled by the human.' });
      await runner.refresh(() => {});
      expect(told.map((item) => item.todo)).not.toContain(d.id);
      expect(sent).toHaveLength(0);
      await decide(invoke, store, d, answer === 'yes' ? 'Continue' : 'Remove these');
      await runner.refresh(() => {});
      await runner.refresh(() => {});
      const after = store.getTodo(d.id)!;
      if (answer === 'no') expect(after.state).toBe('removed');
      else expect(after).toMatchObject({ state: 'blocked', blockedBy: 'check', dependsOn: [] });
    } finally {
      db.close();
    }
  });

  test('the edge follows a replaced replacement to the live step', async () => {
    const { db, store, invoke, step, runner, sent, told, work } = setup();
    try {
      const opened = await invoke('neo.matter.propose', {
        sourcePlan: null,
        title: 'Replacement chain',
        request: 'A, then D; B and then C replace A.',
        todos: [step('A', []), { ...step('D', [0]), ...work }, step('B', []), step('C', [])],
      });
      const [a, d, b, c] = opened.todos;
      await invoke('neo.todo.remove', { todoId: a.id, reason: 'Replaced.', replacedBy: b.id });
      await invoke('neo.todo.remove', { todoId: b.id, reason: 'Replaced.', replacedBy: c.id });
      await runner.refresh(() => {});
      expect(told.filter((item) => item.todo === d.id)).toEqual([]);
      expect(asked(store, d)).toBeUndefined();
      expect(store.getTodo(d.id)).toMatchObject({ state: 'todo', dependsOn: [c.id] });
      expect(sent).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test('a replacement that waits for the dependent does not take the edge', async () => {
    const { db, store, invoke, step, runner, work } = setup();
    try {
      const opened = await invoke('neo.matter.propose', {
        sourcePlan: null,
        title: 'Replacement cycle',
        request: 'A, then D; B replaces A.',
        todos: [step('A', []), { ...step('D', [0]), ...work }, step('B', [])],
      });
      const [a, d, b] = opened.todos;
      expect(await invoke('neo.todo.edit', { todoId: b.id, after: [d.id] })).toMatchObject({
        ok: true,
      });
      await invoke('neo.todo.remove', { todoId: a.id, reason: 'Replaced.', replacedBy: b.id });
      expect(store.getTodo(d.id)?.dependsOn).toEqual([a.id]);
      await decide(invoke, store, d, 'Continue');
      await runner.refresh(() => {});
      expect(store.getTodo(d.id)).toMatchObject({ state: 'doing', dependsOn: [] });
    } finally {
      db.close();
    }
  });

  test('Continue keeps waiting on the other prerequisites', async () => {
    const { db, store, invoke, step, runner, sent, work } = setup();
    try {
      const opened = await invoke('neo.matter.propose', {
        sourcePlan: null,
        title: 'Two prerequisites',
        request: 'Finish A and B before D.',
        todos: [step('A', []), { ...step('B', []), ...work }, { ...step('D', [0, 1]), ...work }],
      });
      const [a, b, d] = opened.todos;
      await runner.advance();
      expect(store.getTodo(b.id)?.state).toBe('doing');
      const before = sent.length;
      await invoke('neo.todo.remove', { todoId: a.id, reason: 'Cancelled by the human.' });
      await decide(invoke, store, d, 'Continue');
      await runner.refresh(() => {});
      expect(store.getTodo(d.id)).toMatchObject({ state: 'todo', dependsOn: [b.id] });
      expect(sent).toHaveLength(before);
      await complete(runner, store.getTodo(b.id)!);
      await runner.refresh(() => {});
      expect(store.getTodo(d.id)?.state).toBe('doing');
      expect(sent).toHaveLength(before + 1);
    } finally {
      db.close();
    }
  });

  test('two removals wait for one decision, and Continue clears both', async () => {
    const { db, store, invoke, step, runner, sent, work } = setup();
    try {
      const opened = await invoke('neo.matter.propose', {
        sourcePlan: null,
        title: 'Two removals',
        request: 'Finish A and B before D.',
        todos: [step('A', []), step('B', []), { ...step('D', [0, 1]), ...work, start: true }],
      });
      const [a, b, d] = opened.todos;
      await invoke('neo.todo.remove', { todoId: a.id, reason: 'Cancelled by the human.' });
      await invoke('neo.todo.remove', { todoId: b.id, reason: 'Cancelled by the human.' });
      expect(asked(store, d)).toBeUndefined();
      await decide(invoke, store, d, 'Continue');
      await runner.refresh(() => {});
      expect(store.getTodo(d.id)).toMatchObject({ state: 'doing', dependsOn: [] });
      expect(sent).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test('a dependent in a sibling ask waits on Neo, with no card', async () => {
    const { db, store, invoke, step } = setup();
    try {
      const root = (await invoke('neo.matter.propose', {
        sourcePlan: null,
        title: 'Root',
        request: 'Plan the work.',
      })) as unknown as {
        matter: { id: string; sessionId: string };
      };
      const child = (id: string) =>
        approveMatter(
          store,
          store.openMatter({
            id,
            parentId: root.matter.id,
            projectId: null,
            sessionId: root.matter.sessionId,
            originMessageId: null,
            title: id,
            sourcePlan: null,
            request: 'Filed work',
            createdAt: Date.now(),
          })
        );
      child('first');
      const second = child('second');
      const a = (await invoke('neo.todo.add', { askId: 'first', ...step('A', []) })).todo;
      const f = store.addTodo(
        'F',
        'second',
        {
          title: 'F',
          doneWhen: 'Finished',
          check: null,
          named: null,
          instruction: null,
          dependsOn: [a.id],
        },
        Date.now()
      );
      await invoke('neo.todo.remove', { todoId: a.id, reason: 'Cancelled by the human.' });
      expect(store.gateQuestions(second)).toEqual([]);
      expect(store.getTodo(f.id)).toMatchObject({ state: 'todo', dependsOn: [a.id] });
    } finally {
      db.close();
    }
  });

  test.each(['plan-repeat', 'plan-repeat-start'] as const)(
    'a repeated plan does not clear a cancelled prerequisite: %s',
    async (mode) => {
      const { db, store, invoke, step, runner, sent, work } = setup();
      try {
        const plan = {
          title: 'Human gate',
          sourcePlan: null,
          request: 'Finish A, B and X before D.',
        };
        const steps = (extra: object) => [
          step('A', []),
          step('B', []),
          step('X', []),
          { ...step('D', [0, 1]), ...work, ...extra },
        ];
        const opened = await invoke('neo.matter.propose', { ...plan, todos: steps({}) });
        const [a, b, x, d] = opened.todos;
        store.updateTodo(store.getTodo(x.id)!, { state: 'done' }, Date.now());
        await invoke('neo.todo.remove', { todoId: a.id, reason: 'Cancelled by the human.' });
        const before = sent.length;
        if (mode === 'plan-repeat')
          await invoke('neo.matter.propose', {
            ...plan,
            todos: [...steps({}).slice(0, 3), { ...step('D', [2]), ...work }],
          });
        else await invoke('neo.matter.propose', { ...plan, todos: steps({}) });
        await runner.refresh(() => {});
        await runner.refresh(() => {});
        expect(store.getTodo(d.id)).toMatchObject({ state: 'todo', dependsOn: [a.id, b.id] });
        expect(sent).toHaveLength(before);
        expect(asked(store, d)).toBeUndefined();
      } finally {
        db.close();
      }
    }
  );

  test('Neo continues a step by giving it after without the removed prerequisite', async () => {
    const { db, store, invoke, step, runner, sent, work } = setup();
    try {
      const opened = await invoke('neo.matter.propose', {
        sourcePlan: null,
        title: 'Continue without it',
        request: 'Finish A and B before D.',
        todos: [step('A', []), step('B', []), { ...step('D', [0, 1]), ...work }],
      });
      const [a, b, d] = opened.todos;
      await invoke('neo.todo.remove', { todoId: a.id, reason: 'Cancelled by the human.' });
      expect(await invoke('neo.todo.edit', { todoId: d.id, after: [b.id] })).toMatchObject({
        ok: true,
      });
      expect(store.getTodo(d.id)?.dependsOn).toEqual([b.id]);
      await complete(runner, store.getTodo(b.id)!);
      await runner.refresh(() => {});
      expect(store.getTodo(d.id)?.state).toBe('doing');
      expect(sent).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test('work in another repository keeps its cancelled prerequisite', async () => {
    const { db, store, invoke, step, sent, runner, work } = setup();
    try {
      const opened = await invoke('neo.matter.propose', {
        sourcePlan: null,
        title: 'Moved step',
        request: 'Finish A before D.',
        todos: [
          step('A', []),
          {
            ...step('D', [0]),
            ...work,
            check: { pack: 'core', kind: 'human_confirmed', params: { questionId: 'synthetic' } },
            named: { repository: 'synthetic/elsewhere' },
          },
        ],
      });
      const [a, d] = opened.todos;
      await invoke('neo.todo.remove', { todoId: a.id, reason: 'Cancelled by the human.' });
      await runner.refresh(() => {});
      expect(store.getTodo(d.id)).toMatchObject({ dependsOn: [a.id] });
      expect(sent).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});

describe('unfinished prerequisites of a started step', () => {
  test('continue cannot answer a pending relayed-session card', async () => {
    const { db, store, sessions, invoke, step, runner, sent, work } = setup();
    try {
      const opened = await invoke('neo.matter.propose', {
        sourcePlan: null,
        title: 'Relayed decision',
        request: 'Ask the human',
        todos: [{ ...step('Work'), ...work }],
      });
      await runner.advance();
      const todo = store.getTodo(opened.todos[0].id)!;
      expect(sessions.readRef(todo.id)).not.toBeNull();
      const card = store.askQuestion(
        'relay-question',
        todo.askId,
        {
          text: 'Choose?',
          kind: 'choice',
          options: ['First', 'Second'],
          multiple: false,
          noLabel: null,
          yesLabel: null,
          todoId: todo.id,
          cause: 'relay-session-proposal',
        },
        Date.now()
      );
      store.updateTodo(
        todo,
        {
          state: 'blocked',
          blockedBy: 'waiting',
          wait: { since: 2 },
          blockedReason: 'Waiting for the human',
        },
        Date.now()
      );
      const before = sent.length;
      const result = await invoke('neo.todo.continue', { todoId: todo.id, message: 'First' });
      expect(result).toMatchObject({
        ok: false,
        reason: expect.stringContaining('human_decision_required:'),
      });
      expect(sent).toHaveLength(before);
      expect(store.getQuestion(card.id)?.state).toBe('open');
      expect(
        requireAcceptedAsk(
          store.getMatter(todo.askId)!,
          null,
          store.listQuestions(todo.askId),
          store.listTodos(todo.askId)
        )
      ).toHaveProperty('reason');
      sessions.completeFollowUp(
        todo.id,
        { ref: { adapter: 'hyperneo', id: 'w' } },
        null,
        Date.now()
      );
      expect(store.getQuestion(card.id)?.state).toBe('open');
      expect(store.getTodo(todo.id)).toMatchObject({ state: 'blocked', blockedBy: 'waiting' });
      store.answerQuestion(store.getQuestion(card.id)!, ['First'], 'button', Date.now());
      expect(
        (await invoke('neo.todo.continue', { todoId: todo.id, message: 'Follow up' })).ok
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  const started = async ({ invoke, runner, store, step, work }: ReturnType<typeof setup>) => {
    const opened = await invoke('neo.matter.propose', {
      sourcePlan: null,
      title: 'Reopened prerequisite',
      request: 'Finish A before J.',
      todos: [
        { ...step('A', []), ...work },
        { ...step('J', [0]), ...work },
      ],
    });
    const [a, j] = opened.todos;
    await runner.advance();
    await complete(runner, store.getTodo(a.id)!);
    await runner.refresh(() => {});
    expect(store.getTodo(j.id)?.state).toBe('doing');
    return { a, j };
  };

  test('continue and retry refuse while a prerequisite is reopened, then run', async () => {
    const context = setup();
    const { db, store, invoke, sent } = context;
    try {
      const { a, j } = await started(context);
      store.updateTodo(store.getTodo(a.id)!, { state: 'doing', finishedAt: null }, Date.now());
      const before = sent.length;
      const continued = await invoke('neo.todo.continue', { todoId: j.id, message: 'Next.' });
      expect(continued).toMatchObject({ ok: false, reason: expect.stringMatching(/^not_ready:/) });
      store.updateTodo(
        store.getTodo(j.id)!,
        { state: 'blocked', blockedBy: 'failure', blockedReason: 'Lost.' },
        Date.now()
      );
      const retried = await invoke('neo.todo.continue', { todoId: j.id });
      expect(retried).toMatchObject({ ok: false, reason: expect.stringMatching(/^not_ready:/) });
      expect(store.getTodo(j.id)?.state).toBe('blocked');
      expect(sent).toHaveLength(before);
      store.updateTodo(store.getTodo(a.id)!, { state: 'done' }, Date.now());
      expect((await invoke('neo.todo.continue', { todoId: j.id })).ok).toBe(true);
      expect(store.getTodo(j.id)?.state).toBe('doing');
      expect(sent).toHaveLength(before + 1);
    } finally {
      db.close();
    }
  });

  test('a cancelled prerequisite never strands a started step', async () => {
    const context = setup();
    const { db, store, invoke, sent } = context;
    try {
      const { a, j } = await started(context);
      store.updateTodo(store.getTodo(a.id)!, { state: 'removed' }, Date.now());
      const before = sent.length;
      expect((await invoke('neo.todo.continue', { todoId: j.id, message: 'Next.' })).ok).toBe(true);
      expect(sent).toHaveLength(before + 1);
    } finally {
      db.close();
    }
  });

  test('a bind target is refused while a prerequisite runs, then binds', async () => {
    const { db, store, invoke, runner, step, work } = setup();
    try {
      const opened = await invoke('neo.matter.propose', {
        sourcePlan: null,
        title: 'Bind waits',
        request: 'Finish X before Y.',
        todos: [{ ...step('X', []), ...work }],
      });
      const [x] = opened.todos;
      await runner.advance();
      const y = {
        ...step('Y', [x.id]),
        askId: x.matterId,
        target: { verb: 'bind', ref: work.target.ref },
      };
      const refused = await invoke('neo.todo.add', y);
      expect(refused).toMatchObject({ ok: false, reason: expect.stringMatching(/^not_ready:/) });
      expect(store.listTodos(x.matterId)).toHaveLength(1);
      await complete(runner, store.getTodo(x.id)!);
      const bound = await invoke('neo.todo.add', y);
      expect(bound.ok).toBe(true);
      expect(store.getTodo(bound.todo.id)?.state).toBe('doing');
    } finally {
      db.close();
    }
  });
});
