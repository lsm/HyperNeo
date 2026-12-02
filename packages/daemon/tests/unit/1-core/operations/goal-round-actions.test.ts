import { describe, expect, test } from 'bun:test';
import {
  GOAL_STEP_SUBMIT,
  createGoalRoundActions,
  runGoalStepSubmit,
  settleDeadGoalStepSubmit,
} from '../../../../src/lib/goals/goal-round-actions.ts';
import { createGoalRoundOperations } from '../../../../src/lib/goals/goal-rounds.ts';
import type {
  GoalSink,
  GoalSinkReceipt,
  GoalStepSubmit,
} from '../../../../src/lib/goals/goal-steps.ts';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';
import { GoalRoundRepository } from '../../../../src/storage/repositories/goal-round-repository.ts';
import { GoalStepRepository } from '../../../../src/storage/repositories/goal-step-repository.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { SessionGoalRepository } from '../../../../src/storage/repositories/session-goal-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const planner: OperationCaller = { source: 'mcp', sessionId: 'round-session', role: 'neo' };

function setup(receipt: (step: GoalStepSubmit) => GoalSinkReceipt = () => ({ ref: 'todo-1' })) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const goals = new SessionGoalRepository(db);
  const rounds = new GoalRoundRepository(db);
  const steps = new GoalStepRepository(db);
  const jobs = new JobQueueRepository(db);
  const goal = goals.create('neo:root', { title: 'Ten paying users', summary: 'Three pay.' }, 1);
  db.prepare(
    `UPDATE neo_goals SET sink = '{"id":"fake","settings":{"lane":"a"}}' WHERE id = ?`
  ).run(goal.id);
  const changes: { goalId: string; outcome: string; status: string }[] = [];
  const ops = [
    ...createGoalRoundOperations({ goals, rounds, steps }),
    ...createGoalRoundActions({
      goals,
      rounds,
      steps,
      changed: async (goalId, outcome) => {
        changes.push({ goalId, outcome, status: goals.get(goalId)!.status });
      },
    }),
  ];
  const call = (name: string, input: Record<string, unknown>) => {
    const op = ops.find((item) => item.name === name)!;
    return op.execute(op.inputSchema.parse(input), planner) as Promise<Record<string, any>>;
  };
  let number = 0;
  const round = () => {
    number += 1;
    db.prepare(
      `INSERT INTO goal_rounds (id, goal_id, number, session_id, started_at, observed_revision, event_cursor)
       VALUES (?, ?, ?, 'round-session', ?, 1, 0)`
    ).run(`r${number}`, goal.id, number, number);
    return `r${number}`;
  };
  const submitted: { step: GoalStepSubmit; settings: unknown }[] = [];
  const sink: GoalSink = {
    id: 'fake',
    submit: async (step) => receipt(step),
  };
  const sinks = async (id: string, settings: unknown) => {
    if (id !== 'fake') return null;
    return {
      ...sink,
      submit: async (step: GoalStepSubmit) => {
        submitted.push({ step, settings });
        return sink.submit(step);
      },
    };
  };
  const deliver = async () => {
    for (const job of jobs.dequeue(GOAL_STEP_SUBMIT, 100))
      await runGoalStepSubmit(job, { steps, rounds, sinks });
  };
  const revision = () => goals.get(goal.id)!.revision;
  const act = (name: string, roundId: string, input: Record<string, unknown> = {}) =>
    call(name, {
      roundId,
      revision: revision(),
      note: `note ${roundId}`,
      summary: 'Four pay.',
      ...input,
    });
  const draft = (title: string) => ({
    title,
    doneWhen: `${title} is done`,
    instruction: `Do ${title}.`,
    plan: false,
  });
  const questions = () =>
    db
      .prepare('SELECT text, answered_at AS answeredAt FROM goal_questions WHERE goal_id = ?')
      .all(goal.id) as { text: string; answeredAt: number | null }[];
  return {
    db,
    goal,
    goals,
    steps,
    call,
    round,
    act,
    draft,
    deliver,
    submitted,
    questions,
    revision,
    changes,
  };
}

describe('goal.round.step', () => {
  test('a round’s steps for one goal are handed out one at a time, plan first', async () => {
    const { db, goal, steps, round, act, draft } = setup();
    try {
      const handed = await act('goal.round.step', round(), {
        steps: [{ ...draft('Plan'), plan: true }, draft('Lane')],
      });
      expect(handed.accepted).toBe(true);
      const jobs = new JobQueueRepository(db);
      const first = jobs.dequeueSessionFifo(GOAL_STEP_SUBMIT, 5, { sessionIdPath: '$.goalId' });
      expect(first.map((job) => job.payload.goalId)).toEqual([goal.id]);
      expect((await steps.get(String(first[0]!.payload.stepId)))?.title).toBe('Plan');
      expect(jobs.dequeueSessionFifo(GOAL_STEP_SUBMIT, 5, { sessionIdPath: '$.goalId' })).toEqual(
        []
      );
    } finally {
      db.close();
    }
  });

  test('hands each step to the goal’s sink and stores the ref it returns', async () => {
    const { db, goal, steps, round, act, draft, deliver, submitted, goals } = setup();
    try {
      const handed = await act('goal.round.step', round(), {
        steps: [draft('Price'), draft('Mail')],
      });
      expect(handed.accepted).toBe(true);
      expect(goals.get(goal.id)!.summary).toBe('Four pay.');
      await deliver();
      expect(submitted.map(({ step }) => step.title)).toEqual(['Price', 'Mail']);
      expect(submitted[0]).toMatchObject({
        settings: { lane: 'a' },
        step: {
          goalId: goal.id,
          doneWhen: 'Price is done',
          instruction: 'Do Price.',
          plan: false,
        },
      });
      const all = await steps.listForGoal(goal.id);
      expect(all.map((step) => [step.roundId, step.status, step.sinkRef])).toEqual([
        ['r1', 'open', 'todo-1'],
        ['r1', 'open', 'todo-1'],
      ]);
      await deliver();
      expect(submitted).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  test('never opens more than three steps', async () => {
    const { db, goal, steps, round, act, draft } = setup();
    try {
      await act('goal.round.step', round(), { steps: [draft('A'), draft('B')] });
      const refused = await act('goal.round.step', round(), { steps: [draft('C'), draft('D')] });
      expect(refused.accepted).toBe(false);
      expect(refused.reason).toStartWith('too_many_open_steps');
      expect(await steps.listForGoal(goal.id)).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  test('a round that read an older revision decides again', async () => {
    const { db, goal, goals, round, call, draft, revision, steps } = setup();
    try {
      const read = revision();
      goals.update(goals.get(goal.id)!, { description: 'Paying means invoiced.' }, Date.now());
      const refused = await call('goal.round.step', {
        roundId: round(),
        revision: read,
        note: 'Price it.',
        summary: 'Stale.',
        steps: [draft('Price')],
      });
      expect(refused.accepted).toBe(false);
      expect(refused.reason).toStartWith('goal_changed');
      expect(goals.get(goal.id)!.summary).toBe('Three pay.');
      expect(await steps.listForGoal(goal.id)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('a round acts once', async () => {
    const { db, round, act, draft } = setup();
    try {
      const roundId = round();
      await act('goal.round.step', roundId, { steps: [draft('A')] });
      const again = await act('goal.round.wait', roundId, { reason: 'A is running.' });
      expect(again.accepted).toBe(false);
      expect(again.reason).toStartWith('round_closed');
    } finally {
      db.close();
    }
  });

  test('the rewritten summary is not news for the next round', async () => {
    const { db, round, act, draft, call } = setup();
    try {
      await act('goal.round.step', round(), { steps: [draft('A')] });
      const brief = await call('goal.round.brief', { roundId: round() });
      expect(brief.brief).toContain('Summary: Four pay.');
      expect(brief.brief).toContain('Round 1 (step): note r1');
      expect(brief.brief.slice(brief.brief.indexOf('Changed since'))).not.toContain('Four pay.');
    } finally {
      db.close();
    }
  });
});

describe('goal round caller', () => {
  test('only the round’s own session can end it', async () => {
    const { db, round, call, revision, draft } = setup();
    try {
      const roundId = round();
      db.prepare("UPDATE goal_rounds SET session_id = 'other-session' WHERE id = ?").run(roundId);
      const refused = await call('goal.round.step', {
        roundId,
        revision: revision(),
        note: 'Price it.',
        summary: 'Three pay.',
        steps: [draft('Price')],
      });
      expect(refused.accepted).toBe(false);
      expect(refused.reason).toStartWith('not_round_session');
    } finally {
      db.close();
    }
  });
});

describe('goal.round.wait', () => {
  test('waits only while a step is open', async () => {
    const { db, round, act, draft } = setup();
    try {
      const idle = await act('goal.round.wait', round(), { reason: 'Nothing yet.' });
      expect(idle.accepted).toBe(false);
      expect(idle.reason).toStartWith('nothing_open');
      await act('goal.round.step', 'r1', { steps: [draft('A')] });
      const waiting = await act('goal.round.wait', round(), { reason: 'A is running.' });
      expect(waiting.accepted).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe('goal.round.ask', () => {
  test('puts the question in the human’s queue', async () => {
    const { db, round, act, questions } = setup();
    try {
      const asked = await act('goal.round.ask', round(), { question: 'Which city first?' });
      expect(asked.accepted).toBe(true);
      expect(questions()).toEqual([{ text: 'Which city first?', answeredAt: null }]);
    } finally {
      db.close();
    }
  });

  test('refuses a question that breaks the Neo card rules, and asks nothing', async () => {
    const { db, round, act, questions } = setup();
    try {
      const id = round();
      expect(await act('goal.round.ask', id, { question: `${'Which city? '.repeat(40)}` })).toEqual(
        { accepted: false, reason: expect.stringMatching(/^card_too_long/) }
      );
      expect(
        await act('goal.round.ask', id, { question: 'Retry job 3f9a1c2e-7b4d-4e21?' })
      ).toEqual({ accepted: false, reason: expect.stringMatching(/^card_internal_id/) });
      expect(await act('goal.round.ask', id, { question: 'The city is open.' })).toEqual({
        accepted: false,
        reason: expect.stringMatching(/^card_no_action/),
      });
      expect(questions()).toEqual([]);
      expect((await act('goal.round.ask', id, { question: 'Which city first?' })).accepted).toBe(
        true
      );
    } finally {
      db.close();
    }
  });
});

describe('goal.round.complete', () => {
  test('completes the goal with its evidence', async () => {
    const { db, goal, goals, round, act, changes } = setup();
    try {
      const done = await act('goal.round.complete', round(), { evidence: 'Ten invoices paid.' });
      expect(done.accepted).toBe(true);
      expect(goals.get(goal.id)!.status).toBe('completed');
      expect(changes).toEqual([{ goalId: goal.id, outcome: 'complete', status: 'completed' }]);
    } finally {
      db.close();
    }
  });
});

describe('goal-step-submit job', () => {
  test('a submit that keeps failing settles its step failed and asks the human', async () => {
    const { db, goal, steps, round, act, draft, questions } = setup();
    try {
      await act('goal.round.step', round(), { steps: [draft('A')] });
      const [step] = await steps.listForGoal(goal.id);
      await settleDeadGoalStepSubmit(
        { payload: { stepId: step!.id }, error: 'neo.todo.add failed: disk full' } as never,
        steps
      );
      expect(await steps.get(step!.id)).toMatchObject({
        status: 'settled',
        outcome: 'failed',
        handoff: expect.stringContaining('neo.todo.add failed: disk full'),
      });
      expect(questions()).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test('a held step stays open and not working with the hold as its note', async () => {
    const { db, goal, steps, round, act, draft, deliver, questions } = setup(() => ({
      held: 'ask_not_accepted: waiting for the human’s yes.',
    }));
    try {
      await act('goal.round.step', round(), { steps: [draft('A')] });
      await deliver();
      const [step] = await steps.listForGoal(goal.id);
      expect(step).toMatchObject({
        status: 'open',
        working: false,
        sinkRef: null,
        note: 'ask_not_accepted: waiting for the human’s yes.',
      });
      expect(questions()).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('a refused step settles failed with the reason and asks the human', async () => {
    const { db, goal, steps, round, act, draft, deliver, questions, call } = setup(() => ({
      reason: 'ask_settled: the ask is closed.',
    }));
    try {
      await act('goal.round.step', round(), { steps: [draft('A')] });
      await deliver();
      const [step] = await steps.listForGoal(goal.id);
      expect(step).toMatchObject({
        status: 'settled',
        outcome: 'failed',
        handoff: 'ask_settled: the ask is closed.',
      });
      expect(questions()).toEqual([
        { text: expect.stringContaining('ask_settled: the ask is closed.'), answeredAt: null },
      ]);
      expect(questions()[0]!.text).toContain('A');
      const brief = await call('goal.round.brief', { roundId: round() });
      expect(brief.brief).toContain('- A (failed): ask_settled: the ask is closed.');
    } finally {
      db.close();
    }
  });

  test('a goal without a known sink refuses its steps', async () => {
    const { db, goal, steps, round, act, draft, deliver } = setup();
    try {
      db.prepare(`UPDATE neo_goals SET sink = NULL WHERE id = ?`).run(goal.id);
      await act('goal.round.step', round(), { steps: [draft('A')] });
      await deliver();
      const [step] = await steps.listForGoal(goal.id);
      expect(step).toMatchObject({ status: 'settled', outcome: 'failed' });
      expect(step!.handoff).toStartWith('no_sink');
    } finally {
      db.close();
    }
  });
});
