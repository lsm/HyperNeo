import { describe, expect, test } from 'bun:test';
import { createGoalStepOperations } from '../../../../src/lib/goals/goal-steps.ts';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';
import { GoalRoundRepository } from '../../../../src/storage/repositories/goal-round-repository.ts';
import { GoalStepRepository } from '../../../../src/storage/repositories/goal-step-repository.ts';
import { SessionGoalRepository } from '../../../../src/storage/repositories/session-goal-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const sink: OperationCaller = { source: 'mcp', sessionId: 'neo:root', role: 'neo' };

function setup() {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const goals = new SessionGoalRepository(db);
  const steps = new GoalStepRepository(db);
  const goal = goals.create(
    'neo:root',
    {
      title: 'Ten paying users',
      description: 'Grow the beta into a paid product.',
      doneTest: 'Ten invoices paid',
      summary: 'Three users pay; pricing page is live.',
    },
    1
  );
  const ops = createGoalStepOperations({ goals, rounds: new GoalRoundRepository(db), steps });
  const call = (name: string, input: unknown) => {
    const op = ops.find((item) => item.name === name)!;
    return op.execute(op.inputSchema.parse(input), sink) as Promise<Record<string, any>>;
  };
  const step = (id: string, createdAt: number) =>
    steps.create({
      id,
      goalId: goal.id,
      title: `Step ${id}`,
      doneWhen: `${id} is done`,
      instruction: `Do ${id}.`,
      createdAt,
    });
  return { db, call, step, steps };
}

describe('goal.step.report', () => {
  test('a working report shows the sink note on the open step', async () => {
    const { db, call, step } = setup();
    try {
      await step('a', 1);
      const reported = await call('goal.step.report', {
        stepId: 'a',
        revision: 1,
        working: false,
        note: 'waiting for the venue to confirm',
      });
      expect(reported).toMatchObject({
        accepted: true,
        applied: true,
        step: { status: 'open', working: false, note: 'waiting for the venue to confirm' },
      });
    } finally {
      db.close();
    }
  });

  test('a step cannot settle without a handoff', async () => {
    const { db, call, step, steps } = setup();
    try {
      await step('a', 1);
      const refused = await call('goal.step.report', {
        stepId: 'a',
        revision: 1,
        working: false,
        note: '',
        outcome: 'done',
      });
      expect(refused.accepted).toBe(false);
      expect(refused.reason).toStartWith('handoff_required');
      expect((await steps.get('a'))?.status).toBe('open');
    } finally {
      db.close();
    }
  });

  test('a late report never moves a settled step back', async () => {
    const { db, call, step, steps } = setup();
    try {
      await step('a', 1);
      const settlement = {
        stepId: 'a',
        revision: 3,
        working: false,
        note: '',
        outcome: 'done',
        handoff: 'Sent the invoice; paid.',
      };
      expect(await call('goal.step.report', settlement)).toMatchObject({
        accepted: true,
        applied: true,
      });
      expect(await call('goal.step.report', settlement)).toMatchObject({
        accepted: true,
        applied: false,
      });
      expect(
        db.prepare("SELECT COUNT(*) AS count FROM goal_events WHERE kind = 'settle'").get()
      ).toEqual({ count: 1 });
      const late = await call('goal.step.report', {
        stepId: 'a',
        revision: 2,
        working: true,
        note: 'still working',
      });
      expect(late).toMatchObject({ accepted: true, applied: false });
      expect(await steps.get('a')).toMatchObject({
        status: 'settled',
        outcome: 'done',
        handoff: 'Sent the invoice; paid.',
      });
    } finally {
      db.close();
    }
  });

  test('a newer report reopens a failed step, and a later settle records the new handoff', async () => {
    const { db, call, step, steps } = setup();
    try {
      await step('a', 1);
      await call('goal.step.report', {
        stepId: 'a',
        revision: 1,
        working: false,
        note: '',
        outcome: 'failed',
        handoff: 'The card was declined.',
      });
      const reopened = await call('goal.step.report', {
        stepId: 'a',
        revision: 2,
        working: true,
        note: 'retrying',
      });
      expect(reopened.step).toMatchObject({
        status: 'open',
        working: true,
        outcome: null,
        handoff: null,
        settledAt: null,
      });
      await call('goal.step.report', {
        stepId: 'a',
        revision: 3,
        working: false,
        note: '',
        outcome: 'done',
        handoff: 'Paid with the second card.',
      });
      expect(await steps.get('a')).toMatchObject({
        status: 'settled',
        outcome: 'done',
        handoff: 'Paid with the second card.',
      });
    } finally {
      db.close();
    }
  });

  test('an unknown step is refused', async () => {
    const { db, call } = setup();
    try {
      const refused = await call('goal.step.report', {
        stepId: 'missing',
        revision: 1,
        working: true,
        note: '',
      });
      expect(refused.accepted).toBe(false);
      expect(refused.reason).toStartWith('not_found');
    } finally {
      db.close();
    }
  });
});

describe('goal.step.brief', () => {
  test('a step reads the aim, the summary, itself and what settled since it was planned', async () => {
    const { db, call, step } = setup();
    try {
      await step('before', 1);
      await call('goal.step.report', {
        stepId: 'before',
        revision: 1,
        working: false,
        note: '',
        outcome: 'done',
        handoff: 'Old handoff from before the step.',
      });
      await step('mine', Date.now() + 1);
      await step('later', Date.now() + 2);
      await step('open', Date.now() + 3);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await call('goal.step.report', {
        stepId: 'later',
        revision: 1,
        working: false,
        note: '',
        outcome: 'failed',
        handoff: 'The venue is closed in March.',
      });
      const read = await call('goal.step.brief', { stepId: 'mine' });
      expect(read.accepted).toBe(true);
      expect(read.brief).toContain('Ten paying users');
      expect(read.brief).toContain('Ten invoices paid');
      expect(read.brief).toContain('Three users pay; pricing page is live.');
      expect(read.brief).toContain('Step mine');
      expect(read.brief).toContain('Do mine.');
      expect(read.brief).toContain('mine is done');
      expect(read.brief).toContain('Step later (failed): The venue is closed in March.');
      expect(read.brief).not.toContain('Old handoff from before the step.');
      expect(read.brief).not.toContain('Step open');
    } finally {
      db.close();
    }
  });

  test('an unknown step is refused', async () => {
    const { db, call } = setup();
    try {
      const refused = await call('goal.step.brief', { stepId: 'missing' });
      expect(refused.accepted).toBe(false);
      expect(refused.reason).toStartWith('not_found');
    } finally {
      db.close();
    }
  });
});
