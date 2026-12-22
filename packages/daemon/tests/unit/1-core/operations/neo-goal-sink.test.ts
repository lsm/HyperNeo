import { neoTodoRunnerWrites } from '../../../../src/storage/repositories/neo-todo-runner-state.ts';
import { describe, expect, test } from 'bun:test';
import { GOAL_STEP_SUBMIT } from '../../../../src/lib/goals/goal-round-actions.ts';
import { createGoalStepOperations } from '../../../../src/lib/goals/goal-steps.ts';
import {
  createNeoTodoSink,
  NEO_GOAL_STEP_REPORT,
  neoAskStartPlace,
  neoGoalSinks,
  queueHeldGoalStepSubmits,
  runNeoGoalStepReport,
} from '../../../../src/lib/neo/goal-sink.ts';
import { createCoreTodoPack } from '../../../../src/lib/neo/core-todo-checks.ts';
import { proposalQuestionId } from '../../../../src/lib/neo/proposal.ts';
import { wireNeoTodoMutations } from '../../../../src/lib/neo/todo-mutation-operation.ts';
import {
  createNeoTodoOperations,
  type NeoTodoControls,
} from '../../../../src/lib/neo/todo-operations.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import { createOperationRegistry } from '../../../../src/lib/operations/registry.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { GoalRoundRepository } from '../../../../src/storage/repositories/goal-round-repository.ts';
import { GoalStepRepository } from '../../../../src/storage/repositories/goal-step-repository.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { SessionGoalRepository } from '../../../../src/storage/repositories/session-goal-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTodoCheckPacks, existingTodoTarget } from '../../helpers/todo-check-packs.ts';

const target = { verb: 'start' as const, adapter: 'claude-desktop' };

function setup(planned = false) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  createCodingPackTables(db);
  const packs = createTodoCheckPacks(db);
  const store = new NeoAskTodoRepository(db);
  store.openMatter({
    id: 'ask',
    projectId: null,
    sessionId: 'neo-a',
    originMessageId: 'm1',
    title: 'Ten paying users',
    request: 'Ten paying users',
    createdAt: 1,
  });
  const controls = {
    userFolder: '/users/me/Results',
    resolveTarget: existingTodoTarget,
    advance: async () => {},
  } as unknown as NeoTodoControls;
  const gateway = gatewayFor(db);
  const goals = new SessionGoalRepository(db);
  const steps = new GoalStepRepository(db);
  const registry = createOperationRegistry([
    ...wireNeoTodoMutations(
      (writeHold) =>
        createNeoTodoOperations(
          store,
          new NeoTodoSessionRepository(db),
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
        userFolder: '/users/me/Results',
        packs: () => packs,
        artifact: () => null,
        stop: async () => null,
        resolveTarget: existingTodoTarget,
        advance: async () => {},
        changed: () => {},
        project: async (todos) => [...todos],
      }
    ),
    ...createGoalStepOperations({ goals, rounds: new GoalRoundRepository(db), steps }),
  ]);
  const invoke = (name: string, input: unknown, caller: Parameters<typeof invokeOperation>[3]) =>
    invokeOperation(registry, name, input, caller);
  const startPlace = neoAskStartPlace(store, new NeoTodoSessionRepository(db), packs);
  const goal = goals.create(
    'neo-a',
    {
      title: 'Ten paying users',
      summary: 'Three pay.',
      ...(planned
        ? {
            planner: { provider: 'anthropic', model: 'sonnet', effort: 'off' },
            sink: { id: 'neo.todo', settings: {} },
          }
        : {}),
    },
    1
  );
  const sink = createNeoTodoSink(
    { askId: 'ask', sessionId: 'neo-a', target },
    { invoke, todos: async (askId) => store.listTodos(askId), startPlace }
  );
  const jobs = new JobQueueRepository(db);
  const reports = () =>
    jobs
      .listJobs({ queue: NEO_GOAL_STEP_REPORT })
      .map((job) => job.payload)
      .sort((a, b) => Number(a.revision) - Number(b.revision));
  const deliver = async () => {
    for (const job of jobs.dequeue(NEO_GOAL_STEP_REPORT, 100))
      await runNeoGoalStepReport(job, invoke);
  };
  const step = async (id: string, plan = false, roundId?: string) => {
    await steps.create({
      id,
      roundId,
      goalId: goal.id,
      title: 'Price the paid plan',
      doneWhen: 'The pricing page lists the paid plan',
      instruction: 'Put the paid plan on the pricing page.',
      plan,
      createdAt: 2,
    });
    return {
      stepId: id,
      goalId: goal.id,
      title: 'Price the paid plan',
      doneWhen: 'The pricing page lists the paid plan',
      instruction: 'Put the paid plan on the pricing page.',
      plan,
    };
  };
  return { db, store, goals, goal, steps, sink, step, reports, deliver, jobs, invoke, startPlace };
}

describe('goal.step.handoff', () => {
  test('only the bound worker can file the evidence that passes its todo check', async () => {
    const { db, store, steps, sink, step, deliver, invoke } = setup();
    try {
      const taken = await sink.submit(await step('s1'));
      if (!('ref' in taken)) throw new Error(JSON.stringify(taken));
      await steps.applyReceipt('s1', taken, 3);
      const ref = { adapter: 'hyperneo' as const, id: 'goal-worker' };
      new NeoTodoSessionRepository(db).bind(taken.ref, ref, 4);
      store.updateTodo(store.getTodo(taken.ref)!, { state: 'doing' }, 4);
      const core = createCoreTodoPack(db, async () => null);
      const todo = store.getTodo(taken.ref)!;
      const handoff = 'The pricing page shows the monthly price.';
      const file = (sessionId: string, outcome: 'done' | 'failed') =>
        invoke(
          'goal.step.handoff',
          { stepId: 's1', outcome, handoff },
          {
            source: 'mcp',
            sessionId,
          }
        );

      expect(await core.todos!.check(todo)).toEqual({ done: false, evidence: null });
      expect(await file('other-worker', 'done')).toMatchObject({
        kind: 'completed',
        value: { accepted: false },
      });
      expect(await file(ref.id, 'failed')).toMatchObject({
        kind: 'completed',
        value: { accepted: true },
      });
      expect(await core.todos!.check(todo)).toEqual({
        done: false,
        evidence: null,
        failed: handoff,
      });
      expect(await file(ref.id, 'done')).toMatchObject({
        kind: 'completed',
        value: { accepted: true },
      });
      await deliver();
      expect(await steps.get('s1')).toMatchObject({ status: 'open', outcome: null });
      expect(await core.todos!.check(todo)).toEqual({ done: true, evidence: handoff });

      store.updateTodo(todo, { state: 'done', evidence: handoff }, 5);
      await deliver();
      expect(await steps.get('s1')).toMatchObject({ status: 'settled', outcome: 'done', handoff });
      expect(await file(ref.id, 'done')).toMatchObject({
        kind: 'completed',
        value: { accepted: false },
      });
    } finally {
      db.close();
    }
  });
});

describe('Neo todo sink', () => {
  for (const status of ['paused', 'archived', 'completed'] as const) {
    test(`${status} holds a queued step without losing a prior receipt`, async () => {
      const { db, store, sink, step, steps } = setup();
      try {
        const taken = await step('taken');
        const prior = await sink.submit(taken);
        expect(prior).toEqual({ ref: expect.any(String) });
        const pending = await step('queued');
        const goals = new SessionGoalRepository(db);
        const stopped = goals.update(goals.get(pending.goalId)!, { status }, 3);
        expect(await sink.submit(taken)).toEqual(prior);
        expect(await sink.submit(pending)).toEqual({
          held: expect.stringContaining('goal_inactive'),
        });
        expect(store.listTodos('ask')).toHaveLength(1);
        expect(await steps.get('queued')).toMatchObject({
          status: 'open',
          sinkRef: null,
          note: expect.stringContaining('goal_inactive'),
        });
        goals.update(stopped, { status: 'active' }, 4);
        const resumed = await sink.submit(pending);
        expect(resumed).toEqual({ ref: expect.any(String) });
        expect(await sink.submit(pending)).toEqual(resumed);
        expect(store.listTodos('ask')).toHaveLength(2);
      } finally {
        db.close();
      }
    });
  }

  test('submit adds one todo on the goal ask and a retry returns the same ref', async () => {
    const { db, store, sink, step } = setup();
    try {
      const submit = await step('s1');
      const taken = await sink.submit(submit);
      expect(taken).toEqual({ ref: expect.any(String) });
      expect(await sink.submit(submit)).toEqual(taken);
      const todos = store.listTodos('ask');
      expect(todos).toHaveLength(1);
      expect(todos[0]).toMatchObject({
        id: (taken as { ref: string }).ref,
        title: 'Price the paid plan',
        doneWhen: 'The pricing page lists the paid plan',
        check: { pack: 'core', kind: 'goal_step', params: { stepId: 's1' } },
        state: 'todo',
      });
      expect(todos[0]!.instruction).toContain('goal.step.brief {stepId: "s1"}');
      expect(todos[0]!.instruction).toContain('Put the paid plan on the pricing page.');
    } finally {
      db.close();
    }
  });

  test('a round step keeps its plan value, and later steps wait on the plan', async () => {
    const { db, store, steps, sink, step } = setup();
    try {
      const plan = (await sink.submit(await step('s1', true))) as { ref: string };
      const lane = (await sink.submit(await step('s2'))) as { ref: string };
      expect((await steps.get('s1'))?.plan).toBe(true);
      expect(store.getMatter('ask')?.sourcePlan).toBeNull();
      expect(store.getTodo(plan.ref)?.plan).toBe(true);
      expect(store.getTodo(lane.ref)).toMatchObject({ dependsOn: [plan.ref] });
      expect(store.getTodo(lane.ref)?.plan).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('an ask with a source plan refuses a non-plan step until its plan step exists', async () => {
    const { db, store, sink, step } = setup();
    try {
      db.prepare(
        "UPDATE neo_matters SET source_plan = 'https://example.test/plan' WHERE id = 'ask'"
      ).run();
      expect(await sink.submit(await step('s1'))).toEqual({
        reason: expect.stringContaining('plan_todo_missing'),
      });
      expect(store.listTodos('ask')).toEqual([]);
      const plan = (await sink.submit(await step('s2', true))) as { ref: string };
      const lane = (await sink.submit(await step('s3'))) as { ref: string };
      expect(store.getTodo(lane.ref)).toMatchObject({ dependsOn: [plan.ref] });
    } finally {
      db.close();
    }
  });

  test('submit holds the step while the ask’s card is unanswered', async () => {
    const { db, store, sink, step } = setup();
    try {
      store.askQuestion(
        proposalQuestionId('ask'),
        'ask',
        {
          text: 'Start it?',
          kind: 'yesno',
          options: null,
          multiple: false,
          noLabel: null,
          yesLabel: null,
        },
        2
      );
      const held = await sink.submit(await step('s1'));
      expect(held).toEqual({ held: expect.stringContaining('ask_not_accepted') });
      expect(store.listTodos('ask')).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('the human’s answer on the ask’s card re-runs its held steps’ submits', async () => {
    for (const answer of ['yes', 'no'] as const) {
      const { db, store, step, jobs, steps } = setup();
      try {
        const card = store.askQuestion(
          proposalQuestionId('ask'),
          'ask',
          {
            text: 'Start it?',
            kind: 'yesno',
            options: null,
            multiple: false,
            noLabel: null,
            yesLabel: null,
          },
          2
        );
        const { goalId } = await step('held');
        await step('taken');
        await step('unsubmitted');
        db.prepare("UPDATE goal_steps SET sink_ref = 'todo-9' WHERE id = 'taken'").run();
        db.prepare(
          "UPDATE goal_steps SET note = 'ask_not_accepted: waiting.' WHERE id = 'held'"
        ).run();
        expect(store.linkMatterGoal('ask', goalId, 3)).toBe(true);
        expect(await steps.get('held')).toMatchObject({ status: 'open', sinkRef: null });
        store.answerQuestion(card, answer, 'button', 4);
        expect(jobs.listJobs({ queue: GOAL_STEP_SUBMIT }).map((job) => job.payload)).toEqual([
          { stepId: 'held', goalId },
        ]);
      } finally {
        db.close();
      }
    }
  });

  test('held steps re-run in the order they were filed, ahead of older submits', async () => {
    const { db, step, jobs } = setup();
    try {
      const { goalId } = await step('z-plan', true);
      await step('a-lane');
      jobs.enqueue({ queue: GOAL_STEP_SUBMIT, payload: { stepId: 'a-lane', goalId } });
      db.prepare("UPDATE goal_steps SET note = 'ask_not_accepted: waiting.'").run();
      queueHeldGoalStepSubmits(jobs, db, { goalId });
      const order: unknown[] = [];
      for (
        let next = jobs.dequeueSessionFifo(GOAL_STEP_SUBMIT, 5, { sessionIdPath: '$.goalId' });
        next.length;
        next = jobs.dequeueSessionFifo(GOAL_STEP_SUBMIT, 5, { sessionIdPath: '$.goalId' })
      ) {
        order.push(...next.map((job) => job.payload.stepId));
        for (const job of next) jobs.complete(job.id, {});
      }
      expect(order).toEqual(['z-plan', 'a-lane', 'a-lane']);
    } finally {
      db.close();
    }
  });

  test('dropping the ask re-runs its held steps’ submits', async () => {
    const { db, store, step, jobs } = setup();
    try {
      const { goalId } = await step('held');
      db.prepare(
        "UPDATE goal_steps SET note = 'ask_not_accepted: waiting.' WHERE id = 'held'"
      ).run();
      expect(store.linkMatterGoal('ask', goalId, 3)).toBe(true);
      store.settleMatter(store.getMatter('ask')!, 'dropped', 'The human dropped it.', 4);
      expect(jobs.listJobs({ queue: GOAL_STEP_SUBMIT }).map((job) => job.payload)).toEqual([
        { stepId: 'held', goalId },
      ]);
    } finally {
      db.close();
    }
  });

  test('a goal with no ask refuses its steps and says the ask is missing', async () => {
    const { db, step, invoke, store, startPlace } = setup();
    try {
      const submit = await step('s1');
      const sink = await neoGoalSinks(() => [], {
        invoke,
        todos: async (askId) => store.listTodos(askId),
        startPlace,
      })('neo.todo', { target }, submit.goalId);
      expect(await sink!.submit(submit)).toEqual({
        reason: expect.stringContaining('no_open_ask:'),
      });
    } finally {
      db.close();
    }
  });

  test('a step with no place starts where the ask’s earlier coding work started', async () => {
    const { db, step, invoke, store, sink, startPlace } = setup();
    try {
      const place = {
        machine: 'mini6',
        name: 'research',
        folder: '/work/research',
        remotes: ['https://github.com/lsm/research.git'],
      };
      const placed = createNeoTodoSink(
        { askId: 'ask', sessionId: 'neo-a', target: { ...target, place } },
        { invoke, todos: async (askId) => store.listTodos(askId), startPlace }
      );
      expect(await placed.submit(await step('s0'))).toEqual({ ref: expect.any(String) });
      const taken = await sink.submit(await step('s1'));
      expect(taken).toEqual({ ref: expect.any(String) });
      expect(new NeoTodoSessionRepository(db).get((taken as { ref: string }).ref)).toMatchObject({
        verb: 'start',
        place,
      });
    } finally {
      db.close();
    }
  });

  test('a step with no place skips a later start outside the ask’s repository', async () => {
    const { db, step, invoke, store, sink, startPlace } = setup();
    try {
      const place = {
        machine: 'mini6',
        name: 'research',
        folder: '/work/research',
        remotes: ['https://github.com/lsm/research.git'],
      };
      const submitAt = async (
        at: typeof place | { machine: string; name: string; folder: string },
        id: string
      ) =>
        createNeoTodoSink(
          { askId: 'ask', sessionId: 'neo-a', target: { ...target, place: at } },
          { invoke, todos: async (askId) => store.listTodos(askId), startPlace }
        ).submit(await step(id));
      expect(await submitAt(place, 's0')).toEqual({ ref: expect.any(String) });
      expect(
        await submitAt({ machine: 'mini6', name: 'notes', folder: '/work/notes' }, 's1')
      ).toEqual({
        ref: expect.any(String),
      });
      const taken = await sink.submit(await step('s2'));
      expect(taken).toEqual({ ref: expect.any(String) });
      expect(new NeoTodoSessionRepository(db).get((taken as { ref: string }).ref)).toMatchObject({
        verb: 'start',
        place,
      });
    } finally {
      db.close();
    }
  });

  test('a sink saved without a target adds the step as Neo’s own step', async () => {
    const { db, step, invoke, store, startPlace } = setup();
    try {
      const sink = await neoGoalSinks(() => [store.getMatter('ask')!], {
        invoke,
        todos: async (askId) => store.listTodos(askId),
        startPlace,
      })('neo.todo', {}, 'goal');
      const taken = await sink!.submit(await step('s1'));
      expect(taken).toEqual({ ref: expect.any(String) });
      expect(new NeoTodoSessionRepository(db).get((taken as { ref: string }).ref)).toBeFalsy();
      expect(store.listTodos('ask')).toMatchObject([{ instruction: expect.any(String) }]);
    } finally {
      db.close();
    }
  });

  test.each(['doneTest', 'mandateRev', 'summary'])(
    'an edit to %s after task creation is checked at worker claim',
    async (field) => {
      const { db, store, goals, goal, step, sink, steps, deliver } = setup(true);
      try {
        expect(store.linkMatterGoal('ask', goal.id, 2)).toBe(true);
        const rounds = new GoalRoundRepository(db);
        expect(await rounds.place(goal.id, 'round', 3)).toMatchObject({ roundId: 'round' });
        const taken = await sink.submit(await step('s1', false, 'round'));
        if (!('ref' in taken)) throw new Error(JSON.stringify(taken));
        goals.update(goal, { [field]: 'Changed' }, 4);
        const result = await gatewayFor(db).call(neoTodoRunnerWrites, 'claim', taken.ref, 5);
        if (field === 'summary') {
          expect(result).toMatchObject({ ok: true });
          expect(store.getTodo(taken.ref)?.startedAt).toBe(5);
        } else {
          expect(result).toMatchObject({ ok: false, reason: 'goal_preview_changed' });
          expect(store.getTodo(taken.ref)).toMatchObject({
            state: 'blocked',
            blockedBy: 'failure',
            startedAt: null,
            blockedReason: expect.stringContaining('goal limits'),
          });
          const queued = new NeoTodoSessionRepository(db).queueFacts().candidates;
          expect(queued.map((todo) => todo.id)).not.toContain(taken.ref);
          await deliver();
          expect(await steps.get('s1')).toMatchObject({
            status: 'settled',
            outcome: 'failed',
            handoff: expect.stringContaining('goal limits'),
          });
        }
      } finally {
        db.close();
      }
    }
  );

  test('saving the same limits leaves a queued step eligible', async () => {
    const { db, goals, goal, step, sink } = setup(true);
    try {
      const limits = { mandateRef: 'mandate.md', mandateRev: 'first' };
      const current = goals.update(goal, limits, 2);
      await new GoalRoundRepository(db).place(goal.id, 'round', 3);
      const waiting = await step('s1', false, 'round');
      goals.update(current, { ...limits, summary: 'New summary' }, 4);
      expect(await sink.submit(waiting)).toEqual({ ref: expect.any(String) });
    } finally {
      db.close();
    }
  });

  test.each(['doneTest', 'mandateRev', 'summary'])(
    'queued work checks changes to %s',
    async (field) => {
      const { db, store, goals, goal, step, sink } = setup(true);
      try {
        expect(store.linkMatterGoal('ask', goal.id, 2)).toBe(true);
        const rounds = new GoalRoundRepository(db);
        expect(await rounds.place(goal.id, 'round', 3)).toMatchObject({ roundId: 'round' });
        const waiting = await step('s1', false, 'round');
        goals.update(goal, { [field]: 'Changed' }, 4);
        const receipt = await sink.submit(waiting);
        if (field === 'summary') {
          expect(receipt).toEqual({ ref: expect.any(String) });
          expect(store.listTodos('ask')).toHaveLength(1);
        } else {
          expect(receipt).toEqual({ reason: expect.stringContaining('goal_preview_changed') });
          expect(store.listTodos('ask')).toHaveLength(0);
        }
      } finally {
        db.close();
      }
    }
  );

  test.each([3, 4, 5])('legacy approval edit at %i relative to step creation at 4', async (at) => {
    const { db, store, goals, goal, step, sink } = setup(true);
    try {
      expect(store.linkMatterGoal('ask', goal.id, 2)).toBe(true);
      const rounds = new GoalRoundRepository(db);
      await rounds.place(goal.id, 'round', 2);
      goals.update(goal, { doneTest: 'Changed' }, at);
      db.prepare(
        "UPDATE goal_events SET detail = json_remove(detail, '$.revision') WHERE kind = 'edit'"
      ).run();
      const waiting = await step('legacy', false, 'round');
      db.prepare('UPDATE goal_steps SET created_at = 4 WHERE id = ?').run(waiting.stepId);
      const receipt = await sink.submit(waiting);
      if (at < 4) expect(receipt).toEqual({ ref: expect.any(String) });
      else expect(receipt).toEqual({ reason: expect.stringContaining('goal_preview_changed') });
    } finally {
      db.close();
    }
  });

  test('submit refuses a step whose ask is settled', async () => {
    const { db, store, sink, step } = setup();
    try {
      db.prepare("UPDATE neo_matters SET status = 'done' WHERE id = 'ask'").run();
      const refused = await sink.submit(await step('s1'));
      expect(refused).toEqual({ reason: expect.stringContaining('ask_settled') });
      expect(store.listTodos('ask')).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe('Neo goal step report job', () => {
  test('the step follows its todo from queued to done', async () => {
    const { db, store, steps, sink, step, deliver } = setup();
    try {
      const { ref } = (await sink.submit(await step('s1'))) as { ref: string };
      await deliver();
      expect(await steps.get('s1')).toMatchObject({ status: 'open', working: true });

      store.updateTodo(store.getTodo(ref)!, { state: 'doing', startedAt: 3 }, 3);
      store.updateTodo(store.getTodo(ref)!, { state: 'done', report: 'Pricing page live.' }, 4);
      await deliver();
      const settled = await steps.get('s1');
      expect(settled).toMatchObject({ status: 'settled', outcome: 'done', working: false });
      expect(settled!.handoff).toContain('Pricing page live.');
    } finally {
      db.close();
    }
  });

  test('a removed todo settles its step dropped with the reason as handoff', async () => {
    const { db, store, steps, sink, step, deliver } = setup();
    try {
      const { ref } = (await sink.submit(await step('s1'))) as { ref: string };
      store.updateTodo(
        store.getTodo(ref)!,
        { state: 'removed', reason: 'The human dropped paid plans.' },
        3
      );
      await deliver();
      const settled = await steps.get('s1');
      expect(settled).toMatchObject({ status: 'settled', outcome: 'dropped' });
      expect(settled!.handoff).toContain('The human dropped paid plans.');
    } finally {
      db.close();
    }
  });

  test('a late report never moves the step back', async () => {
    const { db, store, steps, sink, step, jobs, invoke } = setup();
    try {
      const { ref } = (await sink.submit(await step('s1'))) as { ref: string };
      store.updateTodo(store.getTodo(ref)!, { state: 'done', report: 'Live.' }, 3);
      const queued = jobs.dequeue(NEO_GOAL_STEP_REPORT, 100);
      expect(queued).toHaveLength(2);
      for (const job of queued.reverse()) await runNeoGoalStepReport(job, invoke);
      expect(await steps.get('s1')).toMatchObject({ status: 'settled', outcome: 'done' });
    } finally {
      db.close();
    }
  });

  test('a started todo shows its step running', async () => {
    const { db, store, steps, sink, step, deliver } = setup();
    try {
      const { ref } = (await sink.submit(await step('s1'))) as { ref: string };
      store.updateTodo(store.getTodo(ref)!, { state: 'doing', startedAt: 3 }, 3);
      await deliver();
      expect(await steps.get('s1')).toMatchObject({
        status: 'open',
        working: true,
        note: 'running',
      });
    } finally {
      db.close();
    }
  });

  test('a write from a stale snapshot still reports the status it restores', async () => {
    const { db, store, steps, sink, step, deliver } = setup();
    try {
      const { ref } = (await sink.submit(await step('s1'))) as { ref: string };
      const stale = store.getTodo(ref)!;
      store.updateTodo(stale, { state: 'doing', startedAt: 3 }, 3);
      const write = Reflect.get(store, 'writeTodo') as (
        todo: typeof stale,
        change: Record<string, unknown>,
        now: number
      ) => unknown;
      write.call(store, stale, { state: 'todo', startedAt: null }, 4);
      await deliver();
      expect(await steps.get('s1')).toMatchObject({ status: 'open', note: 'queued' });
    } finally {
      db.close();
    }
  });

  test('a change that keeps the step’s status queues no report', async () => {
    const { db, store, sink, step, reports } = setup();
    try {
      const { ref } = (await sink.submit(await step('s1'))) as { ref: string };
      const before = reports().length;
      store.updateTodo(store.getTodo(ref)!, { title: 'Price the paid plan (v2)' }, 3);
      expect(reports()).toHaveLength(before);
    } finally {
      db.close();
    }
  });

  test('todos that are not goal steps queue no report', async () => {
    const { db, store, reports } = setup();
    try {
      store.addTodo(
        'plain',
        'ask',
        { title: 'Plain', doneWhen: 'Seen', check: null, instruction: null, named: null },
        2
      );
      store.updateTodo(store.getTodo('plain')!, { state: 'done' }, 3);
      expect(reports()).toEqual([]);
    } finally {
      db.close();
    }
  });
});
