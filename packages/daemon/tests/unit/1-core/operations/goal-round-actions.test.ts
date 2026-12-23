import { describe, expect, test } from 'bun:test';
import {
  GOAL_STEP_SUBMIT,
  createGoalRoundActions,
  runGoalStepSubmit,
  settleDeadGoalStepSubmit,
} from '../../../../src/lib/goals/goal-round-actions.ts';
import { createGoalAnswerOperation } from '../../../../src/lib/goals/goal-answer.ts';
import { createGoalRoundOperations } from '../../../../src/lib/goals/goal-rounds.ts';
import type {
  GoalSink,
  GoalSinkReceipt,
  GoalStepSubmit,
} from '../../../../src/lib/goals/goal-steps.ts';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';
import { GoalRoundRepository } from '../../../../src/storage/repositories/goal-round-repository.ts';
import {
  appendGoalEvent,
  insertGoalQuestion,
} from '../../../../src/storage/repositories/goal-round-worker.ts';
import { GoalStepRepository } from '../../../../src/storage/repositories/goal-step-repository.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { SessionGoalRepository } from '../../../../src/storage/repositories/session-goal-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const cardJob: OperationCaller = { source: 'internal', role: 'neo' };
const planner: OperationCaller = { source: 'mcp', sessionId: 'round-session', role: 'neo' };

function setup(
  receipt: (step: GoalStepSubmit) => GoalSinkReceipt = () => ({ ref: 'todo-1' }),
  stepLimit?: number
) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const goals = new SessionGoalRepository(db);
  const rounds = new GoalRoundRepository(db);
  const steps = new GoalStepRepository(db);
  const jobs = new JobQueueRepository(db);
  const initial = {
    title: 'Ten paying users',
    summary: 'Three pay.',
    doneTest: 'Ten invoices paid.',
    stepLimit,
  };
  const goal = goals.create('neo:root', initial, 1);
  db.prepare(
    `UPDATE neo_goals SET sink = '{"id":"fake","settings":{"lane":"a"}}' WHERE id = ?`
  ).run(goal.id);
  const changes: { goalId: string; outcome: string; status: string }[] = [];
  const ops = [
    createGoalAnswerOperation({ goals, rounds }),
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
  const call = (name: string, input: Record<string, unknown>, caller = planner) => {
    const op = ops.find((item) => item.name === name)!;
    return op.execute(op.inputSchema.parse(input), caller) as Promise<Record<string, any>>;
  };
  let number = 0;
  const round = (cursor = 0) => {
    number += 1;
    db.prepare(
      `INSERT INTO goal_rounds (id, goal_id, number, session_id, started_at, observed_revision, event_cursor)
       VALUES (?, ?, ?, 'round-session', ?, 1, ?)`
    ).run(`r${number}`, goal.id, number, number, cursor);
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
      measure: { observed: 'No new reading.', verdict: 'unknown', from: [] },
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
    rounds,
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
        measure: { observed: 'No new reading.', verdict: 'unknown', from: [] },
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

  test('a batch must fit the remaining allowance and a failed step still counts', async () => {
    const { db, round, act, draft, deliver, submitted, call } = setup(
      () => ({ reason: 'Unavailable' }),
      1
    );
    try {
      const first = round();
      const over = await act('goal.round.step', first, { steps: [draft('A'), draft('B')] });
      expect(over.reason).toStartWith('step_limit:');
      await deliver();
      expect(submitted).toHaveLength(0);
      const submit = () => act('goal.round.step', first, { steps: [draft('A')] });
      expect((await Promise.all([submit(), submit()])).filter((r) => r.accepted)).toHaveLength(1);
      await deliver();
      expect(submitted).toHaveLength(1);
      const next = round();
      expect((await call('goal.round.brief', { roundId: next })).brief).toContain(
        'Steps remaining: 0 of 1'
      );
      const retry = await act('goal.round.step', next, { steps: [draft('Retry')] });
      expect(retry.reason).toStartWith('step_limit:');
      await deliver();
      expect(submitted).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test('zero steps still allows the planner to ask for a decision', async () => {
    const { db, round, act, draft } = setup(undefined, 0);
    try {
      const id = round();
      expect((await act('goal.round.step', id, { steps: [draft('A')] })).reason).toStartWith(
        'step_limit:'
      );
      expect(
        (await act('goal.round.ask', id, { question: 'How should we proceed?' })).accepted
      ).toBe(true);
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
        measure: { observed: 'No new reading.', verdict: 'unknown', from: [] },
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
  test('an untimed wait still needs an open step, even with a met reading', async () => {
    const { db, round, act, draft } = setup();
    try {
      const idle = await act('goal.round.wait', round(), { reason: 'Nothing yet.' });
      expect(idle.accepted).toBe(false);
      expect(idle.reason).toStartWith('nothing_open');
      await act('goal.round.step', 'r1', { steps: [draft('A')] });
      const waiting = await act('goal.round.wait', round(), {
        reason: 'A is running.',
        measure: measured([1]),
      });
      expect(waiting.accepted).toBe(true);
    } finally {
      db.close();
    }
  });

  test('records a timed wait together with a one-shot wake for that goal', async () => {
    const { db, goal, rounds, round, act } = setup();
    try {
      const id = round();
      const now = Date.now();
      const until = now + 86_400_000;
      for (const invalid of [now, now + 31 * 86_400_000])
        expect(
          await act('goal.round.wait', id, { reason: 'Check later.', until: invalid })
        ).toEqual(refused('bad_until'));
      const jobs = new JobQueueRepository(db);
      expect(jobs.listJobs({ queue: 'goal.wake' })).toEqual([]);
      expect(await act('goal.round.wait', id, { reason: 'Check later.', until })).toMatchObject({
        accepted: true,
      });
      expect(await rounds.get(id)).toMatchObject({ outcome: 'wait', waitUntil: until });
      expect(jobs.listJobs({ queue: 'goal.wake' })).toMatchObject([
        { status: 'pending', runAt: until, payload: { goalId: goal.id } },
      ]);
      expect(jobs.dequeue('goal.wake', 1)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('refuses a fourth consecutive timed wait for the same reading', async () => {
    const { db, round, rounds, act } = setup();
    try {
      const until = Date.now() + 86_400_000;
      for (let count = 0; count < 3; count++) {
        const id = round();
        expect(await act('goal.round.wait', id, { reason: 'Check later.', until })).toMatchObject({
          accepted: true,
        });
        await rounds.end(id, `question-${count}`, null, Date.now());
      }
      const fourth = round();
      expect(await act('goal.round.wait', fourth, { reason: 'Check later.', until })).toEqual(
        refused('wait_unchanged')
      );
      expect(
        await act('goal.round.wait', fourth, {
          reason: 'Check again after the new reading.',
          until,
          measure: { observed: 'Four invoices paid.', verdict: 'unknown', from: [] },
        })
      ).toMatchObject({ accepted: true });
      expect(new JobQueueRepository(db).listJobs({ queue: 'goal.wake' })).toHaveLength(4);
    } finally {
      db.close();
    }
  });

  test('a superseded wake leaves the newer wait in place until its own deadline', async () => {
    const { db, goal, round, rounds, act } = setup();
    try {
      const firstDeadline = Date.now() + 86_400_000;
      const laterDeadline = firstDeadline + 86_400_000;
      for (const until of [firstDeadline, laterDeadline]) {
        const id = round(1);
        expect(await act('goal.round.wait', id, { reason: 'Check later.', until })).toMatchObject({
          accepted: true,
        });
        await rounds.end(id, `after-${id}`, null, Date.now());
      }
      db.prepare("UPDATE neo_goals SET planner = '{}' WHERE id = ?").run(goal.id);
      const jobs = new JobQueueRepository(db).listJobs({ queue: 'goal.wake', status: 'pending' });
      expect(jobs.map((job) => job.runAt).sort((a, b) => a - b)).toEqual([
        firstDeadline,
        laterDeadline,
      ]);
      expect(await rounds.place(goal.id, 'at-first-deadline', firstDeadline)).toEqual({
        place: 'wait',
      });
      expect(await rounds.place(goal.id, 'at-later-deadline', laterDeadline)).toEqual({
        place: 'think',
        roundId: 'at-later-deadline',
      });
    } finally {
      db.close();
    }
  });

  test('keeps the round open if writing its wake fails', async () => {
    const { db, goal, goals, round, rounds, act } = setup();
    try {
      const id = round();
      const revision = goals.get(goal.id)!.revision;
      db.exec(`CREATE TRIGGER reject_goal_wake BEFORE INSERT ON job_queue
        WHEN new.queue = 'goal.wake' BEGIN SELECT RAISE(ABORT, 'wake refused'); END;`);
      await expect(
        act('goal.round.wait', id, {
          reason: 'Check later.',
          until: Date.now() + 86_400_000,
        })
      ).rejects.toThrow('wake refused');
      expect(await rounds.get(id)).toMatchObject({ outcome: null, waitUntil: null });
      expect(goals.get(goal.id)!.revision).toBe(revision);
    } finally {
      db.close();
    }
  });
});

describe('goal.state.get reading sources', () => {
  test('only returns the cited report from this goal, even after another report arrives', async () => {
    const { db, goal, goals, round, act, call } = setup();
    try {
      const other = goals.create('neo:root', { title: 'Other' }, 1);
      appendGoalEvent(db, {
        goalId: other.id,
        at: 4,
        kind: 'settle',
        by: 'worker',
        detail: { stepId: 'private', outcome: 'done', handoff: 'Different goal.' },
      });
      settleEvent(db, goal.id);
      const read = (includeSources?: boolean) =>
        call('goal.state.get', { goalId: goal.id, includeSources });
      expect((await read(true)).summary.reading).toBeNull();
      expect(
        await act('goal.round.ask', round(2), { ...confirmation, measure: measured([1, 2, 2]) })
      ).toMatchObject({ accepted: true });
      appendGoalEvent(db, {
        goalId: goal.id,
        at: 6,
        kind: 'settle',
        by: 'worker',
        detail: { stepId: 'invoice', outcome: 'failed', handoff: 'Later correction.' },
      });
      expect((await read()).summary.reading).not.toHaveProperty('sources');
      expect((await read(true)).summary.reading.sources).toEqual([
        { seq: 2, at: 5, stepId: 'invoice', outcome: 'done', handoff: 'Ten invoices paid.' },
      ]);
      goals.update(goals.get(goal.id)!, { doneTest: 'Twenty invoices paid.' }, 7);
      expect((await read(true)).summary.reading).toBeNull();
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

const measured = (from: number[]) => ({
  observed: 'Ten invoices paid.',
  verdict: 'met' as const,
  from,
});
const refused = (code: string) => ({
  accepted: false,
  reason: expect.stringMatching(new RegExp(`^${code}:`)),
});
const confirmation = { question: 'Can you confirm that ten invoices were paid?' };

function settleEvent(db: Database, goalId: string) {
  appendGoalEvent(db, {
    goalId,
    at: 5,
    kind: 'settle',
    by: 'worker',
    detail: { stepId: 'invoice', outcome: 'done', handoff: 'Ten invoices paid.' },
  });
}

describe('goal.round.ask', () => {
  test('requires citations from this goal and accounts for a settle that lands mid-round', async () => {
    const { db, goal, goals, round, act, rounds, call } = setup();
    try {
      const other = goals.create('neo:root', { title: 'Other' }, 1);
      for (let i = 0; i < 4; i++) settleEvent(db, other.id);
      const id = round(1);
      const ask = (from: number[]) =>
        act('goal.round.ask', id, { ...confirmation, measure: measured(from) });
      expect(await ask([5])).toEqual(refused('bad_measure'));
      expect(await ask([])).toEqual(refused('bad_measure'));
      settleEvent(db, goal.id);
      expect(await ask([1])).toEqual(refused('unmeasured_settle'));
      expect(await ask([1, 2])).toMatchObject({ accepted: true });
      expect(await rounds.get(id)).toMatchObject({ measure: measured([1, 2]) });
      const question = db
        .prepare('SELECT id, purpose, round_id AS roundId FROM goal_questions')
        .get() as {
        id: string;
        purpose: string | null;
        roundId: string | null;
      };
      expect(question).toMatchObject({ purpose: 'confirm', roundId: id });
      expect(
        await call(
          'goal.answer',
          { goalId: goal.id, questionId: question.id, answer: 'yes', answeredBy: 'button' },
          cardJob
        )
      ).toMatchObject({ accepted: true });
      const next = round(3);
      const brief = await call('goal.round.brief', { roundId: next });
      expect(brief.brief).toContain('#2 invoice (done): Ten invoices paid.');
      expect(brief.brief).toContain('#3 The human answered');
      expect(brief.brief).toContain('Ten invoices paid.');
      expect(brief.brief).toContain('met');
      expect(brief.brief).toContain('1, 2');
      expect(await act('goal.round.complete', next, { measure: measured([2, 3]) })).toMatchObject({
        accepted: true,
      });
    } finally {
      db.close();
    }
  });
});

describe('goal.round.complete', () => {
  test('distinguishes a superseded confirmation from a missing question', async () => {
    const { db, goal, goals, round, act, call } = setup();
    try {
      await act('goal.round.ask', round(1), { ...confirmation, measure: measured([1]) });
      const { questions } = await call('goal.state.get', { goalId: goal.id });
      goals.update(goals.get(goal.id)!, { doneTest: 'Twenty invoices paid.' }, 1);
      const answer = (questionId: string) =>
        call(
          'goal.answer',
          { goalId: goal.id, questionId, answer: 'yes', answeredBy: 'button' },
          cardJob
        );
      expect(await answer(questions[0].id)).toEqual(refused('standard_changed'));
      expect(await answer('missing')).toEqual(refused('not_found'));
    } finally {
      db.close();
    }
  });

  test('accepts a new confirmation after the same round rereads the edited standard', async () => {
    const { db, goal, goals, round, act, call, rounds } = setup();
    try {
      const id = round(1);
      goals.update(goal, { doneTest: 'At least ten paid invoices.' }, Date.now());
      const ask = { ...confirmation, measure: measured([1]) };
      expect(await act('goal.round.ask', id, { ...ask, revision: goal.revision })).toEqual(
        refused('goal_changed')
      );
      expect(await act('goal.round.ask', id, ask)).toMatchObject({ accepted: true });
      const { questions } = await call('goal.state.get', { goalId: goal.id });
      expect(questions).toHaveLength(1);
      expect(
        await call(
          'goal.answer',
          {
            goalId: goal.id,
            questionId: questions[0].id,
            answer: 'yes',
            answeredBy: 'button',
          },
          cardJob
        )
      ).toMatchObject({ accepted: true });
      const yes = (await rounds.eventsAfter(goal.id, 0)).at(-1)!;
      expect(
        await act('goal.round.complete', round(yes.seq), {
          measure: measured([yes.seq]),
        })
      ).toMatchObject({ accepted: true });
    } finally {
      db.close();
    }
  });

  test('keeps the goal active when the standard is near', async () => {
    const { db, goal, goals, round, act } = setup();
    try {
      const done = await act('goal.round.complete', round(), {
        measure: { observed: 'Nine invoices paid.', verdict: 'near', from: [1] },
      });
      expect(done).toEqual(refused('not_met'));
      expect(goals.get(goal.id)!.status).toBe('active');
    } finally {
      db.close();
    }
  });

  test('completes once with a cited button yes to the same reading', async () => {
    const { db, goal, goals, round, act, rounds, changes, call, draft } = setup();
    try {
      const first = round(1);
      const reading = measured([1]);
      expect(await act('goal.round.complete', first, { measure: reading })).toEqual(
        refused('met_needs_confirm')
      );
      expect(
        await act('goal.round.step', first, { steps: [draft('Invoice')], measure: reading })
      ).toEqual(refused('met_needs_confirm'));
      expect(await act('goal.round.wait', first, { reason: 'Idle.', measure: reading })).toEqual(
        refused('met_needs_confirm')
      );
      expect(
        await act('goal.round.ask', first, { ...confirmation, measure: reading })
      ).toMatchObject({
        accepted: true,
      });
      const {
        questions: [question],
      } = await call('goal.state.get', { goalId: goal.id });
      const answer = { goalId: goal.id, questionId: question.id, answer: 'yes' };
      for (const caller of [
        { source: 'rpc' },
        { source: 'mcp', role: 'neo', sessionId: 'neo' },
        { source: 'mcp', role: 'long_term_agent', sessionId: 'plain' },
      ] satisfies OperationCaller[]) {
        expect(await call('goal.answer', { ...answer, answeredBy: 'button' }, caller)).toEqual(
          refused('card_only')
        );
      }
      expect(await call('goal.answer', { ...answer, answeredBy: 'chat' }, cardJob)).toEqual(
        refused('button_only')
      );
      expect(await call('goal.answer', { ...answer, answeredBy: 'button' }, cardJob)).toMatchObject(
        {
          accepted: true,
        }
      );
      const id = round(2);
      const measure = measured([2]);
      expect(
        await act('goal.round.complete', id, { measure: { ...measure, observed: 'Other' } })
      ).toEqual(refused('met_needs_confirm'));
      const done = await act('goal.round.complete', id, { measure });
      expect(done.accepted).toBe(true);
      expect(await act('goal.round.complete', id, { measure })).toEqual(refused('round_closed'));
      expect(goals.get(goal.id)!.status).toBe('completed');
      expect((await rounds.get(id))?.measure).toEqual(measure);
      expect(
        (await rounds.eventsAfter(goal.id, 0))
          .filter((event) => event.kind === 'complete')
          .map((event) => event.detail)
      ).toEqual([{ roundId: id }]);
      expect(changes.at(-1)).toEqual({ goalId: goal.id, outcome: 'complete', status: 'completed' });
    } finally {
      db.close();
    }
  });

  test('requires an intervening settle to be cited before completing', async () => {
    const { db, goal, round, act } = setup();
    try {
      const id = round(1);
      settleEvent(db, goal.id);
      expect(await act('goal.round.complete', id, { measure: measured([1]) })).toEqual(
        refused('unmeasured_settle')
      );
      expect(await act('goal.round.complete', id, { measure: measured([1, 2]) })).toEqual(
        refused('met_needs_confirm')
      );
    } finally {
      db.close();
    }
  });

  test.each([
    'decline',
    'newer decline',
    'standard edit',
    'unchanged standard',
    'new settle',
    'status edits',
  ])('checks confirmation after %s', async (change) => {
    const { db, goal, goals, round, act, call, rounds } = setup();
    const confirm = async (from: number[]) => {
      const id = round(from.at(-1));
      expect(
        await act('goal.round.ask', id, { ...confirmation, measure: measured(from) })
      ).toMatchObject({ accepted: true });
      const state = await call('goal.state.get', { goalId: goal.id });
      return state.questions.find((question: { roundId: string }) => question.roundId === id).id;
    };
    const answer = (questionId: string, words: string) =>
      call(
        'goal.answer',
        { goalId: goal.id, questionId, answer: words, answeredBy: 'button' },
        cardJob
      );
    try {
      const first = await confirm([1]);
      if (change === 'new settle') settleEvent(db, goal.id);
      const words = change === 'decline' ? 'No, one payment was refunded.' : 'yes';
      expect(await answer(first, words)).toMatchObject({ accepted: true });
      const events = await rounds.eventsAfter(goal.id, 0);
      const event = events.at(-1)!;
      expect(event.detail).toMatchObject({ answer: words, answeredBy: 'button' });
      if (change === 'newer decline') await answer(await confirm([event.seq]), 'no');
      if (change === 'standard edit')
        goals.update(goals.get(goal.id)!, { doneTest: 'Eleven paid invoices' }, 6);
      if (change === 'unchanged standard')
        goals.update(goals.get(goal.id)!, { doneTest: goal.doneTest }, 6);
      if (change === 'status edits') {
        goals.update(goals.get(goal.id)!, { status: 'paused' }, 6);
        goals.update(goals.get(goal.id)!, { status: 'active' }, 7);
      }
      const current = (await rounds.eventsAfter(goal.id, 0)).at(-1)!.seq;
      const done = await act('goal.round.complete', round(current), {
        measure: measured([event.seq]),
      });
      expect(done).toMatchObject(
        change === 'status edits' || change === 'unchanged standard'
          ? { accepted: true }
          : refused('met_needs_confirm')
      );
    } finally {
      db.close();
    }
  });

  test('keeps an open step working before it asks for confirmation', async () => {
    const { db, round, act, draft } = setup();
    try {
      await act('goal.round.step', round(), { steps: [draft('Invoice')] });
      const id = round(1);
      const measure = measured([1]);
      expect(await act('goal.round.ask', id, { ...confirmation, measure })).toEqual(
        refused('steps_open')
      );
      expect(await act('goal.round.complete', id, { measure })).toEqual(refused('steps_open'));
      expect(
        await act('goal.round.wait', id, { reason: 'Invoice in progress.', measure })
      ).toMatchObject({ accepted: true });
    } finally {
      db.close();
    }
  });
});

describe('goal.answer for a migrated goal', () => {
  test('only the answer to the standard question supplies the done test', async () => {
    const { db, goal, goals, round, act, call, draft, rounds } = setup();
    try {
      db.prepare(
        `UPDATE neo_goals SET done_test = NULL, planner = '{"provider":"anthropic","model":"sonnet","effort":"medium"}' WHERE id = ?`
      ).run(goal.id);
      insertGoalQuestion(db, {
        id: 'migration',
        goalId: goal.id,
        text: 'How should this goal resume?',
        askedAt: 3,
      });
      await call('goal.answer', { goalId: goal.id, questionId: 'migration', answer: 'Resume.' });
      expect(goals.get(goal.id)?.doneTest).toBeNull();
      const id = round(2);
      const step = (roundId: string) =>
        act('goal.round.step', roundId, { steps: [draft('Invoice')] });
      expect(await step(id)).toEqual(refused('no_standard'));
      expect(await act('goal.round.ask', id, { question: 'When is the goal done?' })).toMatchObject(
        { accepted: true }
      );
      const question = db
        .prepare("SELECT id FROM goal_questions WHERE purpose = 'standard'")
        .get() as { id: string };
      const before = goals.get(goal.id)!.revision;
      expect(
        await call('goal.answer', {
          goalId: goal.id,
          questionId: question.id,
          answer: 'Ten invoices paid.',
        })
      ).toMatchObject({ accepted: true });
      expect(goals.get(goal.id)).toMatchObject({
        doneTest: 'Ten invoices paid.',
        revision: before + 1,
      });
      expect((await rounds.eventsAfter(goal.id, 0)).at(-1)).toMatchObject({
        kind: 'edit',
        detail: { doneTest: 'Ten invoices paid.' },
      });
      expect(await step(round())).toMatchObject({ accepted: true });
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
      expect(brief.brief).toMatch(/#\d+ A \(failed\): ask_settled: the ask is closed\./);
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
