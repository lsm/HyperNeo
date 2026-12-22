import { describe, expect, test } from 'bun:test';
import { placeOf } from '../../../../src/lib/goals/goal-round-admit.ts';
import { createGoalRoundOperations } from '../../../../src/lib/goals/goal-rounds.ts';
import { createGoalStepOperations } from '../../../../src/lib/goals/goal-steps.ts';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';
import { GoalRoundRepository } from '../../../../src/storage/repositories/goal-round-repository.ts';
import { GoalStepRepository } from '../../../../src/storage/repositories/goal-step-repository.ts';
import { SessionGoalRepository } from '../../../../src/storage/repositories/session-goal-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const sink: OperationCaller = { source: 'mcp', sessionId: 'neo:root', role: 'neo' };

function setup(roundContext?: () => Promise<string[]>) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const goals = new SessionGoalRepository(db);
  const steps = new GoalStepRepository(db);
  const goal = goals.create(
    'neo:root',
    { title: 'Ten paying users', doneTest: 'Ten invoices paid', summary: 'Three users pay.' },
    1
  );
  const rounds = new GoalRoundRepository(db);
  const ops = [
    ...createGoalStepOperations({ goals, rounds, steps }),
    ...createGoalRoundOperations({ goals, rounds, steps, roundContext }),
  ];
  const call = (name: string, input: unknown) => {
    const op = ops.find((item) => item.name === name)!;
    return op.execute(op.inputSchema.parse(input), sink) as Promise<Record<string, any>>;
  };
  const step = (id: string, roundId: string | null = null, createdAt = Date.now()) =>
    steps.create({
      id,
      goalId: goal.id,
      roundId,
      title: `Step ${id}`,
      doneWhen: `${id} is done`,
      instruction: `Do ${id}.`,
      createdAt,
    });
  const settle = (stepId: string, revision: number, outcome: string, handoff: string) =>
    call('goal.step.report', { stepId, revision, working: false, note: '', outcome, handoff });
  const lastSeq = () =>
    (
      db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM goal_events WHERE goal_id = ?')
        .get(goal.id) as { seq: number }
    ).seq;
  const round = (number: number, note: string, outcome: string | null = 'step') =>
    db
      .prepare(
        `INSERT INTO goal_rounds (id, goal_id, number, session_id, started_at, ended_at,
           observed_revision, event_cursor, outcome, note)
         VALUES (?, ?, ?, NULL, ?, ?, 1, ?, ?, ?)`
      )
      .run(
        `r${number}`,
        goal.id,
        number,
        number,
        outcome ? number : null,
        lastSeq(),
        outcome,
        note
      );
  const edit = (summary: string) => goals.update(goals.get(goal.id)!, { summary }, Date.now());
  return { db, goal, call, step, settle, round, edit };
}

describe('placeOf', () => {
  const base = {
    status: 'active' as const,
    unansweredQuestions: 0,
    running: false,
    lastCursor: 4,
    lastSeq: 4,
    openSteps: 1,
    waitUntil: null,
  };

  test('an unanswered question puts the goal with the human before anything else', () => {
    expect(placeOf({ ...base, unansweredQuestions: 1, running: true, lastSeq: 9 }, 99)).toBe(
      'human'
    );
  });

  test('a running round is thinking even when something is new', () => {
    expect(placeOf({ ...base, running: true, lastSeq: 9 }, 99)).toBe('thinking');
  });

  test('an event after the last round, or no open step, starts a round', () => {
    expect(placeOf({ ...base, lastSeq: 5 }, 99)).toBe('think');
    expect(placeOf({ ...base, openSteps: 0 }, 99)).toBe('think');
    expect(placeOf({ ...base, lastCursor: null, lastSeq: 0, openSteps: 0 }, 99)).toBe('think');
  });

  test('open steps with nothing new wait', () => {
    expect(placeOf(base, 99)).toBe('wait');
  });

  test('a timed wait ends at the deadline or at the next event', () => {
    const timed = { ...base, openSteps: 0, waitUntil: 100 };
    expect(placeOf(timed, 99)).toBe('wait');
    expect(placeOf(timed, 100)).toBe('think');
    expect(placeOf({ ...timed, lastSeq: 5 }, 99)).toBe('think');
    expect(placeOf({ ...timed, status: 'paused' }, 99)).toBeNull();
    expect(placeOf({ ...timed, openSteps: 1 }, 100)).toBe('wait');
  });

  test('only active goals are placed', () => {
    for (const status of ['paused', 'completed', 'archived'] as const)
      expect(placeOf({ ...base, status, openSteps: 0 }, 99)).toBeNull();
  });
});

describe('goal.round.brief', () => {
  test('refuses a brief if the goal changes while reading its confirmed limits', async () => {
    const started = Promise.withResolvers<void>();
    const limits = Promise.withResolvers<string[]>();
    const { db, round, call, edit } = setup(async () => {
      started.resolve();
      return limits.promise;
    });
    try {
      round(1, '', null);
      const pending = call('goal.round.brief', { roundId: 'r1' });
      await started.promise;
      edit('The target changed.');
      limits.resolve(['One report']);
      expect(await pending).toEqual({
        accepted: false,
        reason: expect.stringContaining('goal_changed'),
      });
      expect((await call('goal.round.brief', { roundId: 'r1' })).brief).toContain(
        'The target changed.'
      );
    } finally {
      db.close();
    }
  });

  test('a round reads the aim, the summary, the recent rounds, the open steps and what changed', async () => {
    const { db, call, step, settle, round, edit } = setup();
    try {
      edit('Summary before round 1.');
      round(1, 'Priced the plan.');
      await step('old', 'r1');
      await settle('old', 1, 'done', 'Pricing page shipped.');
      edit('Two pay now.');
      round(2, 'Asked three users.');
      await step('call', 'r2');
      await step('mail', 'r2');
      await call('goal.step.report', {
        stepId: 'mail',
        revision: 1,
        working: false,
        note: 'waiting for replies',
      });
      await settle('call', 1, 'failed', 'Nobody answered the phone.');
      await call('goal.step.report', { stepId: 'call', revision: 2, working: true, note: 'retry' });
      edit('Three users pay.');
      round(3, '', null);
      const read = await call('goal.round.brief', { roundId: 'r3' });
      expect(read.accepted).toBe(true);
      const brief = read.brief as string;
      expect(brief).toContain('Goal: Ten paying users');
      expect(brief).toContain('Done when: Ten invoices paid');
      expect(brief).toContain('Summary: Three users pay.');
      expect(brief.indexOf('Round 2 (step): Asked three users.')).toBeLessThan(
        brief.indexOf('Round 1 (step): Priced the plan.')
      );
      expect(brief).toContain('- Step old (done): Pricing page shipped.');
      expect(brief).toContain('- Step mail: waiting for replies');
      const changed = brief.slice(brief.indexOf('Changed since round 2 began'));
      expect(changed).toContain('\n#5 Step call (failed): Nobody answered the phone.');
      expect(changed).toContain('\n#6 Goal edited by daemon: {"summary":"Three users pay."}');
      expect(changed).not.toContain('Pricing page shipped.');
      expect(changed).not.toContain('Two pay now.');
      expect(read.revision).toBe(4);
    } finally {
      db.close();
    }
  });

  test('the first round sees every goal event', async () => {
    const { db, call, round, edit } = setup();
    try {
      db.prepare("UPDATE goal_events SET detail = ? WHERE kind = 'create'").run(
        JSON.stringify({ requestHash: 'internal-receipt' })
      );
      edit('Two pay now.');
      round(1, '', null);
      const read = await call('goal.round.brief', { roundId: 'r1' });
      expect(read.brief).toContain('No earlier rounds.');
      expect(read.brief).toContain('Goal created by neo:root');
      expect(read.brief).not.toContain('internal-receipt');
      expect(read.brief).toContain('Two pay now.');
    } finally {
      db.close();
    }
  });

  test('only the last ten rounds are in full', async () => {
    const { db, call, round } = setup();
    try {
      for (let number = 1; number <= 12; number += 1) round(number, `note ${number}.`);
      const read = await call('goal.round.brief', { roundId: 'r12' });
      expect(read.brief).toContain('Round 11 (step): note 11.');
      expect(read.brief).toContain('Round 2 (step): note 2.');
      expect(read.brief).not.toContain('Round 1 (step): note 1.');
    } finally {
      db.close();
    }
  });

  test('an unknown round is refused', async () => {
    const { db, call } = setup();
    try {
      const refused = await call('goal.round.brief', { roundId: 'missing' });
      expect(refused.accepted).toBe(false);
      expect(refused.reason).toStartWith('not_found');
    } finally {
      db.close();
    }
  });
});

describe('goal.step.brief', () => {
  test('an update that changes no goal field is not a goal event', async () => {
    const { db, goal, call, step } = setup();
    try {
      await step('mine', null, 0);
      new SessionGoalRepository(db).update(goal, {}, Date.now());
      const read = await call('goal.step.brief', { stepId: 'mine' });
      expect(read.brief).not.toContain('Goal edited');
    } finally {
      db.close();
    }
  });

  test('a step that starts after the goal changed reads a brief that says so', async () => {
    const { db, call, step, edit } = setup();
    try {
      edit('Old summary before the step.');
      await new Promise((resolve) => setTimeout(resolve, 5));
      await step('mine');
      await new Promise((resolve) => setTimeout(resolve, 5));
      edit('The venue moved to Friday.');
      const read = await call('goal.step.brief', { stepId: 'mine' });
      const changed = read.brief.slice(read.brief.indexOf('Changed since this step was planned'));
      expect(changed).toContain('The venue moved to Friday.');
      expect(changed).not.toContain('Old summary before the step.');
    } finally {
      db.close();
    }
  });
});
