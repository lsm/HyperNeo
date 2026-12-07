import { describe, expect, test } from 'bun:test';
import { createGoalAnswerOperation } from '../../../../src/lib/goals/goal-answer.ts';
import { GOAL_NEEDS_HUMAN } from '../../../../src/lib/goals/goal-round-admit.ts';
import {
  NEO_GOAL_ANSWER,
  runNeoGoalAnswer,
  runNeoGoalNeedsHuman,
  planGoalCardSync,
} from '../../../../src/lib/neo/goal-sink.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import { GoalRoundRepository } from '../../../../src/storage/repositories/goal-round-repository.ts';
import { insertGoalQuestion } from '../../../../src/storage/repositories/goal-round-worker.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { SessionGoalRepository } from '../../../../src/storage/repositories/session-goal-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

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
  const deps = { store, rounds, goals, neoSession };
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
  return {
    db,
    store,
    rounds,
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
