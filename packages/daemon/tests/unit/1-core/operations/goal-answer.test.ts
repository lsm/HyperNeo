import { describe, expect, test } from 'bun:test';
import { createGoalAnswerOperation } from '../../../../src/lib/goals/goal-answer.ts';
import { GOAL_PLACE } from '../../../../src/lib/goals/goal-round-admit.ts';
import { runGoalPlace } from '../../../../src/lib/goals/goal-place.ts';
import { createGoalRoundOperations } from '../../../../src/lib/goals/goal-rounds.ts';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';
import { GoalRoundRepository } from '../../../../src/storage/repositories/goal-round-repository.ts';
import { insertGoalQuestion } from '../../../../src/storage/repositories/goal-round-worker.ts';
import { GoalStepRepository } from '../../../../src/storage/repositories/goal-step-repository.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { SessionGoalRepository } from '../../../../src/storage/repositories/session-goal-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const human: OperationCaller = { source: 'rpc' };
const planner = {
  provider: 'anthropic',
  model: 'claude-opus-5-5',
  effort: 'medium',
};

function setup() {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const goals = new SessionGoalRepository(db);
  const rounds = new GoalRoundRepository(db);
  const steps = new GoalStepRepository(db);
  const jobs = new JobQueueRepository(db);
  const goal = goals.create(
    'neo:root',
    {
      title: 'Ten paying users',
      summary: 'Three pay.',
      planner,
      sink: { id: 'neo.todo', settings: {} },
    },
    1
  );
  const ops = [
    ...createGoalRoundOperations({ goals, rounds, steps }),
    createGoalAnswerOperation({ rounds, goals }),
  ];
  const call = (name: string, input: Record<string, unknown>, caller = human) => {
    const op = ops.find((item) => item.name === name)!;
    return op.execute(op.inputSchema.parse(input), caller) as Promise<Record<string, any>>;
  };
  const place = async () => {
    const results = [];
    for (const job of jobs.dequeue(GOAL_PLACE, 100)) results.push(await runGoalPlace(job, rounds));
    return results;
  };
  const ask = (id: string, text: string) =>
    insertGoalQuestion(db, { id, goalId: goal.id, text, askedAt: 2 });
  return { db, goal, goals, steps, call, place, ask };
}

describe('goal.answer', () => {
  test('the last answer moves the goal from the human to a new round', async () => {
    const { db, goal, call, place, ask } = setup();
    try {
      await place();
      db.prepare('UPDATE goal_rounds SET ended_at = 3, outcome = ?').run('ask');
      ask('q1', 'Which city?');
      ask('q2', 'Which budget?');

      expect(
        await call('goal.answer', {
          goalId: goal.id,
          questionId: 'q1',
          answer: 'Berlin',
        })
      ).toEqual({ accepted: true, questionId: 'q1' });
      expect(await place()).toEqual([{ goalId: goal.id, place: 'human' }]);

      await call('goal.answer', {
        goalId: goal.id,
        questionId: 'q2',
        answer: '500 EUR',
      });
      expect(await place()).toEqual([
        { goalId: goal.id, place: 'think', roundId: expect.any(String) },
      ]);

      const round = db.prepare('SELECT id FROM goal_rounds WHERE ended_at IS NULL').get() as {
        id: string;
      };
      const { brief } = await call(
        'goal.round.brief',
        { roundId: round.id },
        { source: 'mcp', role: 'goal_round', sessionId: 'round' }
      );
      expect(brief).toContain('The human answered "Which city?": Berlin');
      expect(brief).toContain('The human answered "Which budget?": 500 EUR');
    } finally {
      db.close();
    }
  });

  test('an answered question or another goal’s question is refused', async () => {
    const { db, goal, goals, call, ask } = setup();
    try {
      ask('q1', 'Which city?');
      await call('goal.answer', {
        goalId: goal.id,
        questionId: 'q1',
        answer: 'Berlin',
      });
      expect(
        await call('goal.answer', {
          goalId: goal.id,
          questionId: 'q1',
          answer: 'Paris',
        })
      ).toEqual({
        accepted: false,
        reason: expect.stringMatching(/^already_answered/),
      });
      const other = goals.create('neo:root', { title: 'Other' }, 1);
      expect(
        await call('goal.answer', {
          goalId: other.id,
          questionId: 'q1',
          answer: 'Paris',
        })
      ).toEqual({
        accepted: false,
        reason: expect.stringMatching(/^not_found/),
      });
      expect(db.prepare("SELECT answer FROM goal_questions WHERE id = 'q1'").get()).toEqual({
        answer: 'Berlin',
      });
    } finally {
      db.close();
    }
  });
  test('a completed or stopped goal refuses answers to its questions', async () => {
    const { db, goal, call, ask } = setup();
    try {
      ask('q1', 'Which city?');
      db.prepare("UPDATE neo_goals SET status = 'archived' WHERE id = ?").run(goal.id);
      expect(
        await call('goal.answer', { goalId: goal.id, questionId: 'q1', answer: 'Berlin' })
      ).toEqual({ accepted: false, reason: expect.stringMatching(/^goal_finished/) });
      expect(db.prepare("SELECT answered_at FROM goal_questions WHERE id = 'q1'").get()).toEqual({
        answered_at: null,
      });
      expect(
        db.prepare("SELECT COUNT(*) AS n FROM goal_events WHERE kind = 'answer'").get()
      ).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });
});

describe('goal.state.get', () => {
  test('shows where the goal is, its open questions, rounds and steps', async () => {
    const { db, goal, steps, call, place, ask } = setup();
    try {
      await place();
      db.prepare("UPDATE goal_rounds SET ended_at = 3, outcome = 'step', note = 'Try ads.'").run();
      const round = db.prepare('SELECT id FROM goal_rounds').get() as {
        id: string;
      };
      await steps.create({
        id: 's1',
        goalId: goal.id,
        roundId: round.id,
        title: 'Run an ad',
        doneWhen: 'An ad ran',
        instruction: 'Run one ad.',
        createdAt: 3,
      });
      ask('q1', 'Which city?');
      expect(await call('goal.state.get', { goalId: goal.id })).toEqual({
        accepted: true,
        place: 'human',
        summary: { next: { kind: 'recovering' }, reading: null },
        questions: [
          {
            id: 'q1',
            goalId: goal.id,
            text: 'Which city?',
            askedAt: 2,
            answeredAt: null,
            answer: null,
            purpose: null,
            roundId: null,
            cardId: null,
          },
        ],
        rounds: [
          expect.objectContaining({
            id: round.id,
            number: 1,
            outcome: 'step',
            note: 'Try ads.',
            measure: null,
          }),
        ],
        steps: [
          expect.objectContaining({
            id: 's1',
            title: 'Run an ad',
            status: 'open',
          }),
        ],
      });
    } finally {
      db.close();
    }
  });

  test('links only to the open replacement and leaves held cards out of the count', async () => {
    const { db, goal, call, place, ask } = setup();
    try {
      await place();
      db.prepare("UPDATE goal_rounds SET ended_at = 3, outcome = 'ask'").run();
      ask('q1', 'Which city?');
      ask('q2', 'Which budget?');
      db.exec(`INSERT INTO neo_matters(id,session_id,title,request,created_at,updated_at) VALUES('m','neo','Goal','Goal',1,1);
        INSERT INTO neo_questions(id,matter_id,text,kind,created_at) VALUES
        ('q1','m','City?','yesno',2), ('q2','m','Budget?','yesno',2), ('new','m','City?','yesno',3);
        UPDATE neo_questions SET state='retired', replaced_by='new' WHERE id='q1';
        UPDATE neo_questions SET held_at=4 WHERE id='q2';`);
      const state = () => call('goal.state.get', { goalId: goal.id });
      expect((await state()).summary.next).toEqual({
        kind: 'needs_answer',
        questionId: 'q1',
        cardId: 'new',
        remaining: 0,
      });
      db.exec("UPDATE neo_questions SET state='retired' WHERE id='new'");
      expect((await state()).summary.next).toEqual({ kind: 'recovering' });
    } finally {
      db.close();
    }
  });

  test('lists questions answered since the oldest listed round, and every open one', async () => {
    const { db, goal, call, place, ask } = setup();
    try {
      await place();
      db.prepare("UPDATE goal_rounds SET ended_at = 3, outcome = 'ask', started_at = 100").run();
      ask('before', 'Asked before the listed rounds?');
      db.prepare(
        "UPDATE goal_questions SET answered_at = 50, answer = 'old', asked_at = 40 WHERE id = 'before'"
      ).run();
      ask('during', 'Which city?');
      db.prepare(
        "UPDATE goal_questions SET answered_at = 300, answer = 'Lisbon', asked_at = 200 WHERE id = 'during'"
      ).run();
      ask('open', 'Which budget?');
      const { questions } = await call('goal.state.get', { goalId: goal.id });
      expect(questions.map((question: { id: string }) => question.id)).toEqual(['open', 'during']);
    } finally {
      db.close();
    }
  });

  test('a missing goal is refused', async () => {
    const { db, call } = setup();
    try {
      expect(await call('goal.state.get', { goalId: 'nope' })).toEqual({
        accepted: false,
        reason: expect.stringMatching(/^not_found/),
      });
    } finally {
      db.close();
    }
  });
});
