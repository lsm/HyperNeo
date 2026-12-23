import { describe, expect, test } from 'bun:test';
import { createGoalAnswerOperation } from '../../../../src/lib/goals/goal-answer.ts';
import { GOAL_NEEDS_HUMAN } from '../../../../src/lib/goals/goal-round-admit.ts';
import {
  runGoalStepSubmit,
  settleDeadGoalStepSubmit,
} from '../../../../src/lib/goals/goal-round-actions.ts';
import type { GoalSinkReceipt } from '../../../../src/lib/goals/goal-steps.ts';
import { previewNeoAnsweredCard } from '../../../../src/lib/neo/answered-cards.ts';
import { NEO_GOAL_CONFIRM } from '../../../../src/lib/neo/button-only-card.ts';
import { projectNeoMatterEntries } from '../../../../src/lib/neo/matter-entries.ts';
import { neoSystemCardKind } from '../../../../src/lib/neo/system-cards.ts';
import {
  NEO_GOAL_ANSWER,
  neoGoalSinks,
  runNeoGoalAnswer,
  runNeoGoalNeedsHuman,
  planGoalCardSync,
} from '../../../../src/lib/neo/goal-sink.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import { GoalRoundRepository } from '../../../../src/storage/repositories/goal-round-repository.ts';
import { insertGoalQuestion } from '../../../../src/storage/repositories/goal-round-worker.ts';
import { GoalStepRepository } from '../../../../src/storage/repositories/goal-step-repository.ts';
import {
  type Job,
  JobQueueRepository,
} from '../../../../src/storage/repositories/job-queue-repository.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { SessionGoalRepository } from '../../../../src/storage/repositories/session-goal-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

function requestConfirmation(db: Database, goalId: string, startRound: () => void) {
  startRound();
  db.prepare("UPDATE goal_rounds SET measure = ? WHERE id = 'r1'").run(
    JSON.stringify({ observed: 'Ten invoices are paid.', verdict: 'met', from: [1] })
  );
  insertGoalQuestion(db, {
    id: 'q1',
    goalId,
    text: 'Is this done?',
    askedAt: 2,
    purpose: 'confirm',
    roundId: 'r1',
  });
}

function setup(
  withAsk = true,
  neoSession: () => string | undefined | Promise<string | undefined> = () => 'neo:root'
) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const store = new NeoAskTodoRepository(db);
  const goals = new SessionGoalRepository(db);
  const rounds = new GoalRoundRepository(db);
  const jobs = new JobQueueRepository(db);
  const goal = goals.create('neo:root', { title: 'Ten paying users' }, 1);
  if (withAsk) {
    store.openMatter({
      id: 'ask',
      goalId: goal.id,
      projectId: null,
      sessionId: 'neo:root',
      originMessageId: 'm1',
      title: 'Ten paying users',
      request: 'Ten paying users',
      createdAt: 1,
    });
  }
  const registry = createOperationRegistry([createGoalAnswerOperation({ rounds, goals })]);
  const steps = new GoalStepRepository(db);
  const deps = { store, db, rounds, steps, goals, neoSession };
  const needsHuman = async () => {
    for (const job of jobs.dequeue(GOAL_NEEDS_HUMAN, 100)) await runNeoGoalNeedsHuman(job, deps);
  };
  const deliverAnswers = async () => {
    for (const job of jobs.dequeue(NEO_GOAL_ANSWER, 100))
      await runNeoGoalAnswer(job, (name, input, caller) =>
        invokeOperation(registry, name, input, caller)
      );
  };
  const ask = (id: string, text: string) =>
    insertGoalQuestion(db, { id, goalId: goal.id, text, askedAt: 2 });
  const goalQuestion = (id: string) =>
    db.prepare('SELECT answer, answered_at AS answeredAt FROM goal_questions WHERE id = ?').get(id);
  const cards = () =>
    store
      .listQuestionsForMatters(store.listGoalMatters(goal.id).map((item) => item.id))
      .filter((card) => card.state === 'open');
  const shown = () =>
    projectNeoMatterEntries(
      store.listGoalMatters(goal.id),
      { todos: [], questions: cards(), links: new Map() } as unknown as Parameters<
        typeof projectNeoMatterEntries
      >[1],
      []
    ).flatMap(({ questions }) => questions);
  const startRound = () =>
    db
      .prepare(
        `INSERT INTO goal_rounds (id, goal_id, number, started_at, observed_revision, event_cursor)
         VALUES ('r1', ?, 1, 1, 1, 0)`
      )
      .run(goal.id);
  return {
    db,
    store,
    rounds,
    steps,
    shown,
    startRound,
    goal,
    needsHuman,
    deliverAnswers,
    ask,
    goalQuestion,
    cards,
  };
}

describe('Neo goal card handler', () => {
  test('each goal question opens one reply card on the goal’s ask', async () => {
    const { db, needsHuman, ask, cards } = setup();
    try {
      ask('q1', 'Which city should the launch be in?');
      await needsHuman();
      ask('q2', 'What budget?');
      await needsHuman();
      expect(
        cards().map(({ id, askId, kind, text, todos }) => ({
          id,
          askId,
          kind,
          text,
          todos,
        }))
      ).toEqual([
        {
          id: 'q1',
          askId: 'ask',
          kind: 'reply',
          text: 'Ten paying users: Which city should the launch be in?',
          todos: [],
        },
        {
          id: 'q2',
          askId: 'ask',
          kind: 'reply',
          text: 'Ten paying users: What budget?',
          todos: [],
        },
      ]);
    } finally {
      db.close();
    }
  });

  test('a repeated job opens no second card', async () => {
    const { db, store, goal, needsHuman, ask, cards } = setup();
    try {
      ask('q1', 'Which city?');
      await needsHuman();
      new JobQueueRepository(db).enqueue({
        queue: GOAL_NEEDS_HUMAN,
        payload: { questionId: 'q1' },
      });
      await needsHuman();
      expect(cards().map((card) => card.id)).toEqual(['q1']);
      expect(store.listGoalMatters(goal.id)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test('a goal without an open ask gets a new ask for its card', async () => {
    const { db, store, goal, needsHuman, ask, cards } = setup(false);
    try {
      ask('q1', 'Which city?');
      await needsHuman();
      const asks = store.listGoalMatters(goal.id);
      expect(asks).toEqual([
        expect.objectContaining({
          sessionId: 'neo:root',
          status: 'open',
          title: goal.title,
        }),
      ]);
      expect(cards().map((card) => card.askId)).toEqual([asks[0]!.id]);
    } finally {
      db.close();
    }
  });

  test('a goal question opens Neo when no Neo session exists yet', async () => {
    const opened: string[] = [];
    const { db, store, goal, needsHuman, ask, cards } = setup(false, async () => {
      opened.push('neo:opened');
      return 'neo:opened';
    });
    try {
      ask('q1', 'Which city?');
      await needsHuman();
      expect(opened).toEqual(['neo:opened']);
      expect(store.listGoalMatters(goal.id)).toEqual([
        expect.objectContaining({ sessionId: 'neo:opened', status: 'open' }),
      ]);
      expect(cards().map((card) => card.id)).toEqual(['q1']);
      await needsHuman();
      expect(opened).toEqual(['neo:opened']);
    } finally {
      db.close();
    }
  });

  test('a stopped goal gets no new ask or card when its card is retired', async () => {
    const { db, store, goal, needsHuman, ask, cards } = setup();
    try {
      ask('q1', 'Which city?');
      await needsHuman();
      db.prepare("UPDATE neo_goals SET status = 'archived' WHERE id = ?").run(goal.id);
      store.settleMatter(store.getMatter('ask')!, 'done', 'Shipped.', 3);
      await needsHuman();
      expect(cards()).toEqual([]);
      expect(store.listGoalMatters(goal.id).map((item) => item.status)).not.toContain('open');
    } finally {
      db.close();
    }
  });

  test('a round that ends without a decision reaches the human as a card they answer', async () => {
    const { db, store, rounds, goal, needsHuman, deliverAnswers, goalQuestion, cards } = setup();
    try {
      db.prepare(
        `INSERT INTO goal_rounds (id, goal_id, number, started_at, observed_revision, event_cursor)
         VALUES ('r1', ?, 1, 1, 1, 0)`
      ).run(goal.id);
      await rounds.end('r1', 'q-none', null, 3);
      await needsHuman();
      const [card] = cards();
      expect(card).toMatchObject({
        id: 'q-none',
        kind: 'reply',
        text: 'Ten paying users: Round 1 ended without a decision.',
      });
      store.answerQuestion(card!, 'Try a smaller step.', 'chat', 5);
      await deliverAnswers();
      expect(goalQuestion('q-none')).toEqual({
        answer: 'Try a smaller step.',
        answeredAt: expect.any(Number),
      });
    } finally {
      db.close();
    }
  });

  test('answering the card answers the goal question', async () => {
    const { db, store, needsHuman, deliverAnswers, ask, goalQuestion } = setup();
    try {
      ask('q1', 'Which city?');
      await needsHuman();
      store.answerQuestion(store.getQuestion('q1')!, 'Berlin', 'button', 5);
      await deliverAnswers();
      expect(goalQuestion('q1')).toEqual({
        answer: 'Berlin',
        answeredAt: expect.any(Number),
      });
    } finally {
      db.close();
    }
  });

  test('answering a card that replaced the first one still answers the goal question', async () => {
    const { db, store, needsHuman, deliverAnswers, ask, goalQuestion } = setup();
    try {
      ask('q1', 'Which city?');
      await needsHuman();
      const old = store.getQuestion('q1')!;
      const replaced = store.replaceQuestion(
        old,
        'q1-b',
        { ...old, text: 'Ten paying users: which launch city?', todos: [] },
        6
      )!;
      store.answerQuestion(replaced, 'Paris', 'chat', 7);
      await deliverAnswers();
      expect(goalQuestion('q1')).toEqual({
        answer: 'Paris',
        answeredAt: expect.any(Number),
      });
    } finally {
      db.close();
    }
  });

  test('settling the goal’s ask reopens its card on another ask, and that card answers the goal', async () => {
    const { db, store, rounds, goal, needsHuman, deliverAnswers, ask, goalQuestion, cards } =
      setup();
    try {
      ask('q1', 'Which city?');
      await needsHuman();
      store.settleMatter(store.getMatter('ask')!, 'done', 'Shipped.', 3);
      expect(cards()).toEqual([]);
      await needsHuman();
      const reopened = cards();
      expect(reopened.map(({ askId, text, kind }) => ({ askId, text, kind }))).toEqual([
        {
          askId: expect.not.stringMatching(/^ask$/),
          text: 'Ten paying users: Which city?',
          kind: 'reply',
        },
      ]);
      expect(store.getMatter(reopened[0]!.askId)).toMatchObject({
        goalId: goal.id,
        status: 'open',
      });
      expect(
        (await rounds.questionsSince(goal.id, 0)).map(({ id, cardId }) => ({ id, cardId }))
      ).toEqual([{ id: 'q1', cardId: reopened[0]!.id }]);
      store.answerQuestion(reopened[0]!, 'Berlin', 'button', 5);
      await deliverAnswers();
      expect(goalQuestion('q1')).toEqual({ answer: 'Berlin', answeredAt: expect.any(Number) });
    } finally {
      db.close();
    }
  });
});

describe('daemon goal cards in the human language', () => {
  const title = 'Ten paying users';
  const step = 'Price the paid plan';

  test.each([
    {
      failure: null,
      text: 'Round 1 ended without a decision.',
      code: 'question.goal.roundUndecided',
      params: { title, number: '1' },
    },
    {
      failure: 'its prompt was not delivered',
      text: 'Round 1 could not start: its prompt was not delivered',
      code: 'question.goal.roundUndelivered',
      params: { title, number: '1' },
    },
    {
      failure: 'Model unavailable',
      text: 'Round 1 could not start: Model unavailable',
      code: 'question.goal.roundFailed',
      params: { title, number: '1', detail: 'Model unavailable' },
    },
  ])('a round card carries $code and still records the typed answer', async (round) => {
    const { db, store, rounds, startRound, needsHuman, deliverAnswers, goalQuestion, shown } =
      setup();
    try {
      startRound();
      await rounds.end('r1', 'q1', round.failure, 3);
      await needsHuman();
      const textCodes = [{ code: round.code, params: round.params }];
      expect(shown()).toEqual([
        expect.objectContaining({
          id: 'q1',
          kind: 'reply',
          text: `${title}: ${round.text}`,
          textCodes,
        }),
      ]);
      store.answerQuestion(store.getQuestion('q1')!, 'Try again.', 'button', 5);
      const answered = store.getQuestion('q1') as Parameters<typeof previewNeoAnsweredCard>[0];
      expect(previewNeoAnsweredCard(answered, [])).toMatchObject({
        kind: 'reply',
        textCodes,
        picked: [{ value: 'Try again.' }],
      });
      await deliverAnswers();
      expect(goalQuestion('q1')).toEqual({ answer: 'Try again.', answeredAt: expect.any(Number) });
    } finally {
      db.close();
    }
  });

  const refusedStep = async (
    settle: (steps: GoalStepRepository, job: Job, rounds: GoalRoundRepository) => Promise<unknown>
  ) => {
    const { db, steps, rounds, goal, needsHuman, shown } = setup();
    try {
      db.prepare('UPDATE neo_goals SET sink = ? WHERE id = ?').run(
        JSON.stringify({ id: 'neo.todo', settings: {} }),
        goal.id
      );
      await steps.create({
        id: 's1',
        goalId: goal.id,
        title: step,
        doneWhen: 'Priced',
        instruction: 'Price it.',
        createdAt: 1,
      });
      const job = { payload: { stepId: 's1' }, error: 'disk full' } as unknown as Job;
      await settle(steps, job, rounds);
      await needsHuman();
      const [card] = shown();
      return { id: card?.id, text: card?.text, textCodes: card?.textCodes };
    } finally {
      db.close();
    }
  };

  test('a refused step card names the step and keeps the recorded reason', async () => {
    const detail = 'place_taken: folder in use.';
    const submit = async (): Promise<GoalSinkReceipt> => ({ reason: detail });
    expect(
      await refusedStep((steps, job, rounds) =>
        runGoalStepSubmit(job, { steps, rounds, sinks: async () => ({ id: 'neo.todo', submit }) })
      )
    ).toEqual({
      id: 'step-refused:s1',
      text: `${title}: The sink refused step "${step}": ${detail}`,
      textCodes: [{ code: 'question.goal.stepRefused', params: { title, step, detail } }],
    });
  });

  test.each([
    ['ask_settled: this ask is done; the todo was not added.', 'stepAskClosed'],
    ['place_required: coding work for o/r starts in its repository.', 'stepNoFolder'],
    ['plan_step_signed: The signed plan and its steps are frozen.', 'stepPlanSigned'],
  ])('a step refused with "%s" has its own code', async (reason, code) => {
    const submit = async (): Promise<GoalSinkReceipt> => ({ reason });
    expect(
      await refusedStep((steps, job, rounds) =>
        runGoalStepSubmit(job, { steps, rounds, sinks: async () => ({ id: 'neo.todo', submit }) })
      )
    ).toMatchObject({
      text: `${title}: The sink refused step "${step}": ${reason}`,
      textCodes: [{ code: `question.goal.${code}`, params: { title, step } }],
    });
  });

  test('a step refused because the goal has no open ask has its own code', async () => {
    const sinks = neoGoalSinks(() => [], {} as Parameters<typeof neoGoalSinks>[1]);
    expect(
      await refusedStep((steps, job, rounds) => runGoalStepSubmit(job, { steps, rounds, sinks }))
    ).toMatchObject({
      text: `${title}: The sink refused step "${step}": no_open_ask: this goal has no open ask for its steps: approve a new one or stop the goal.`,
      textCodes: [{ code: 'question.goal.stepNoAsk', params: { title, step } }],
    });
  });

  test('a step that never reached the sink has its own code and keeps the error', async () => {
    expect(await refusedStep((steps, job) => settleDeadGoalStepSubmit(job, steps))).toMatchObject({
      text: `${title}: The sink refused step "${step}": submit_failed: the step could not be handed to its sink: disk full`,
      textCodes: [
        { code: 'question.goal.stepSubmitFailed', params: { title, step, detail: 'disk full' } },
      ],
    });
  });

  test('a goal left without an open ask by an upgrade carries its code', async () => {
    const { db, needsHuman, ask, shown } = setup();
    try {
      ask('q1', 'This goal has no open ask for its steps: approve a new one or stop the goal.');
      await needsHuman();
      expect(shown()[0].textCodes).toEqual([{ code: 'question.goal.noAsk', params: { title } }]);
    } finally {
      db.close();
    }
  });

  test('words the goal session wrote stay as they are, even when they match a daemon sentence', async () => {
    const { db, needsHuman, ask, shown } = setup();
    try {
      ask('q1', 'Round 1 ended without a decision.');
      await needsHuman();
      const [card] = shown();
      expect(card.text).toBe(`${title}: Round 1 ended without a decision.`);
      expect(card).not.toHaveProperty('textCodes');
    } finally {
      db.close();
    }
  });

  test('a round card reopened on another ask keeps its codes', async () => {
    const { db, store, rounds, startRound, needsHuman, shown } = setup();
    try {
      startRound();
      await rounds.end('r1', 'q1', null, 3);
      await needsHuman();
      store.settleMatter(store.getMatter('ask')!, 'done', 'Shipped.', 3);
      await needsHuman();
      const [card] = shown();
      expect(card.id).not.toBe('q1');
      expect(card.textCodes).toEqual([
        { code: 'question.goal.roundUndecided', params: { title, number: '1' } },
      ]);
    } finally {
      db.close();
    }
  });

  test('a card stored without its values keeps its text and is still answered', async () => {
    const { db, store, needsHuman, deliverAnswers, ask, goalQuestion, shown } = setup();
    try {
      ask('q1', 'Round 1 ended without a decision.');
      const text = `${title}: Round 1 ended without a decision.`;
      store.askQuestion(
        'q1',
        'ask',
        { text, kind: 'reply', options: null, multiple: false, noLabel: null, yesLabel: null },
        2
      );
      await needsHuman();
      expect(shown().map((card) => card.text)).toEqual([text]);
      store.answerQuestion(store.getQuestion('q1')!, 'Keep going.', 'button', 5);
      await deliverAnswers();
      expect(goalQuestion('q1')).toMatchObject({ answer: 'Keep going.' });
    } finally {
      db.close();
    }
  });

  test('an in-flight confirmation cannot reopen after the standard changes', async () => {
    const { db, goal, startRound, needsHuman, cards } = setup(true, () => {
      new SessionGoalRepository(db).update(goal, { doneTest: 'Twenty paid invoices' }, 6);
      return 'neo:root';
    });
    try {
      requestConfirmation(db, goal.id, startRound);
      await needsHuman();
      expect(cards()).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('a queued answer cannot confirm an old standard after it changes', async () => {
    const { db, store, startRound, goal, needsHuman, deliverAnswers, goalQuestion, rounds } =
      setup();
    try {
      requestConfirmation(db, goal.id, startRound);
      await needsHuman();
      store.answerQuestion(store.getQuestion('q1')!, 'yes', 'button', 5);
      new SessionGoalRepository(db).update(goal, { doneTest: 'Twenty paid invoices' }, 6);
      await deliverAnswers();
      expect(goalQuestion('q1')).toMatchObject({ answer: null });
      expect(await rounds.questionsSince(goal.id, 0)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('the confirm card is a listed kind that shows only what the goal session wrote', async () => {
    const { db, store, startRound, goal, needsHuman, deliverAnswers, goalQuestion, shown } =
      setup();
    try {
      requestConfirmation(db, goal.id, startRound);
      await needsHuman();
      const [card] = shown();
      expect(card).toMatchObject({
        kind: 'yesno',
        cause: NEO_GOAL_CONFIRM,
        text: `${title}: Is this done?\n\nTen invoices are paid.`,
      });
      expect(card).not.toHaveProperty('textCodes');
      expect(neoSystemCardKind(card.cause)).not.toBeNull();
      store.answerQuestion(store.getQuestion('q1')!, 'yes', 'button', 5);
      await deliverAnswers();
      expect(goalQuestion('q1')).toMatchObject({ answer: 'yes' });
    } finally {
      db.close();
    }
  });
});

describe('planGoalCardSync', () => {
  const cases: {
    status: Parameters<typeof planGoalCardSync>[0];
    open: string[];
    retire: string[];
  }[] = [
    { status: 'paused', open: [], retire: [] },
    { status: undefined, open: [], retire: [] },
    { status: 'active', open: ['q1', 'q2', 'q3'], retire: [] },
    { status: 'completed', open: [], retire: ['q1-current'] },
    { status: 'archived', open: [], retire: ['q1-current'] },
  ];

  test.each(cases)('plans cards when the status change is $status', ({ status, open, retire }) => {
    const plan = planGoalCardSync(status, [
      { id: 'q1', answeredAt: null, card: { id: 'q1-current', state: 'open' } },
      { id: 'q2', answeredAt: null, card: { id: 'q2', state: 'retired' } },
      { id: 'q3', answeredAt: null, card: null },
      { id: 'q4', answeredAt: 5, card: { id: 'q4', state: 'open' } },
    ]);
    expect(plan.open).toEqual(open);
    expect(plan.retire.map(({ id }) => id)).toEqual(retire);
  });
});
