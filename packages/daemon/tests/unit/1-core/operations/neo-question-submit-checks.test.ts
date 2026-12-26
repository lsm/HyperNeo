import { describe, expect, test } from 'bun:test';
import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import type { LanguageSetting } from '@hyperneo/shared/types/settings';
import type { NeoCardPolicyDecision } from '../../../../src/lib/neo/pack-contract.ts';
import { createNeoQuestionOperations } from '../../../../src/lib/neo/question-operations.ts';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTodoCheckPacks, pendingTodoCheck } from '../../helpers/todo-check-packs.ts';

const owner: OperationCaller = { source: 'mcp', sessionId: 'neo-a', role: 'neo' };
const choice = { askId: 'ask', kind: 'choice', text: 'Apply it?', options: ['Apply'] };
const heldReason =
  'question_held: the human put this card aside; leave it until they answer it or take it back.';
const scopeChanged = 'card_scope_changed: retry with current tracking.';
const stepsChanged = 'plan_steps_changed: ask for sign-off on the current design and steps.';

type Receipt = { ok: true; question: NeoQuestion } | { ok: false; reason: string };

function setup() {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const store = new NeoAskTodoRepository(db);
  store.openMatter({
    id: 'ask',
    projectId: null,
    sessionId: 'neo-a',
    originMessageId: 'm1',
    title: 'Card checks',
    request: 'Check the card again before writing it',
    createdAt: 1,
  });
  const draft = { doneWhen: 'Merged', check: null, instruction: 'Do it', named: null };
  const plan = store.addTodo('t1', 'ask', { ...draft, title: 'Plan' }, 1);
  const step = store.addTodo('t2', 'ask', { ...draft, title: 'Step' }, 1);
  const now = {
    decision: null as NeoCardPolicyDecision | null,
    language: undefined as LanguageSetting | undefined,
  };
  const packs = [
    { id: 'fake', cardPolicy: () => now.decision },
    ...createTodoCheckPacks(db),
  ] as unknown as ReturnType<NonNullable<Parameters<typeof createNeoQuestionOperations>[9]>>;
  const op = createNeoQuestionOperations(
    store,
    async () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => packs,
    undefined,
    () => now.language
  ).find(({ name }) => name === 'neo.question.ask')!;
  const ask = async (input: object) =>
    (await op.execute(
      op.inputSchema.parse({ retireWhen: pendingTodoCheck, ...input }),
      owner
    )) as Receipt;
  const opened = async () => {
    const receipt = await ask(choice);
    if (!receipt.ok) throw new Error(receipt.reason);
    return receipt.question;
  };
  const changeBeforeWrite = (change: () => void) => {
    const write = store.writeCardReply.bind(store);
    store.writeCardReply = ((...args: Parameters<typeof write>) => {
      change();
      return write(...args);
    }) as typeof store.writeCardReply;
  };
  const hold = (id: string) => {
    const get = store.getQuestion.bind(store);
    store.getQuestion = (questionId) => {
      const found = get(questionId);
      return found && questionId === id ? { ...found, heldAt: 2 } : found;
    };
  };
  const facts: ReturnType<NeoAskTodoRepository['planFacts']> = {
    merged: false,
    managed: false,
    todo: { ...plan, state: 'done', deliveryScope: 'design' },
    plan: true,
    steps: [step],
    cards: [],
    subject: { revision: 'r1', scope: 'design', fingerprint: 'f1' },
  };
  store.getCheckable = () => plan;
  store.planFacts = () => facts;
  const signoff = () =>
    ask({
      ...choice,
      todoId: plan.id,
      signoff: true,
      todos: [step.id],
      retireWhen: undefined,
    });
  return { store, now, ask, opened, changeBeforeWrite, hold, facts, plan, signoff };
}

const reject: NeoCardPolicyDecision = {
  kind: 'reject',
  reason: 'fake_rejected: the pack changed its mind.',
};

describe('neo.question.ask rechecks the card as it writes it', () => {
  test('a pack that now rejects the card', async () => {
    const f = setup();
    f.changeBeforeWrite(() => {
      f.now.decision = reject;
    });
    expect(await f.ask(choice)).toEqual({ ok: false, reason: reject.reason });
    expect(f.store.listQuestions('ask')).toEqual([]);
  });

  test('a verified key that no longer matches', async () => {
    const f = setup();
    const verify = async () => null;
    f.now.decision = { kind: 'verify', key: 'before', verify };
    f.changeBeforeWrite(() => {
      f.now.decision = { kind: 'verify', key: 'after', verify };
    });
    expect(await f.ask(choice)).toEqual({ ok: false, reason: scopeChanged });
    expect(f.store.listQuestions('ask')).toEqual([]);
  });

  test.each([
    { askId: 'other', todoId: 't1' },
    { askId: 'ask', todoId: 't2' },
  ])('a tracked scope that moved to %o', async (scope) => {
    const f = setup();
    f.changeBeforeWrite(() => {
      f.now.decision = { kind: 'scope', ...scope };
    });
    expect(await f.ask({ ...choice, todoId: 't1' })).toEqual({ ok: false, reason: scopeChanged });
    expect(f.store.listQuestions('ask')).toEqual([]);
  });

  test('a sign-off whose plan did not change is written', async () => {
    expect(await setup().signoff()).toMatchObject({ ok: true });
  });

  test('a sign-off whose design moved on', async () => {
    const f = setup();
    f.changeBeforeWrite(() => {
      f.facts.subject = { revision: 'r2', scope: 'design', fingerprint: 'f1' };
    });
    expect(await f.signoff()).toEqual({ ok: false, reason: stepsChanged });
    expect(f.store.listQuestions('ask')).toEqual([]);
  });

  test('a sign-off whose plan now refuses the check', async () => {
    const f = setup();
    f.changeBeforeWrite(() => {
      f.facts.todo = { ...f.plan, state: 'done', deliveryScope: 'implementation' };
      f.facts.steps = [];
    });
    const refused = await f.signoff();
    expect(!refused.ok && refused.reason).toStartWith('successor_missing:');
    expect(f.store.listQuestions('ask')).toEqual([]);
  });

  test('a card whose language setting changed', async () => {
    const f = setup();
    f.changeBeforeWrite(() => {
      f.now.language = 'zh-Hans';
    });
    const refused = await f.ask(choice);
    expect(!refused.ok && refused.reason).toStartWith('card_language:');
    expect(f.store.listQuestions('ask')).toEqual([]);
  });

  test('a replaced card the human put aside meanwhile', async () => {
    const f = setup();
    const old = await f.opened();
    f.changeBeforeWrite(() => f.hold(old.id));
    expect(await f.ask({ ...choice, text: 'Apply now?', replaces: old.id })).toEqual({
      ok: false,
      reason: heldReason,
    });
    expect(f.store.listQuestions('ask')).toHaveLength(1);
  });

  test('a replaced card that closed meanwhile', async () => {
    const f = setup();
    const old = await f.opened();
    f.changeBeforeWrite(() => {
      f.store.answerQuestion(old, ['Apply'], 'button', Date.now());
    });
    expect(await f.ask({ ...choice, text: 'Apply now?', replaces: old.id })).toEqual({
      ok: false,
      reason: 'question_closed: the question to replace is no longer open.',
    });
    expect(f.store.listQuestions('ask')).toHaveLength(1);
  });

  test('reports the pack before the plan, and the plan before a held card', async () => {
    for (const rejected of [true, false]) {
      const f = setup();
      const old = await f.opened();
      f.changeBeforeWrite(() => {
        if (rejected) f.now.decision = reject;
        f.facts.subject = null;
        f.hold(old.id);
      });
      expect(
        await f.ask({
          ...choice,
          text: 'Sign off?',
          todoId: f.plan.id,
          signoff: true,
          todos: ['t2'],
          retireWhen: undefined,
          replaces: old.id,
        })
      ).toEqual({ ok: false, reason: rejected ? reject.reason : stepsChanged });
    }
  });
});
