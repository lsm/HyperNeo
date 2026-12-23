import { workerInputWrites } from '../../../../src/storage/repositories/worker-input-worker.ts';
import { SessionGoalRepository } from '../../../../src/storage/repositories/session-goal-repository.ts';
import { GoalStepRepository } from '../../../../src/storage/repositories/goal-step-repository.ts';
import { GoalRoundRepository } from '../../../../src/storage/repositories/goal-round-repository.ts';
import { createNeoTodoRunner } from '../../../../src/lib/neo/todo-runner.ts';
import { createNeoTodoAccountsOperation } from '../../../../src/lib/neo/todo-accounts-operation.ts';
import { readDriverOutcome } from '../../../../src/lib/neo/driver-work.ts';
import { catchUpWorkerTurns } from '../../../../src/lib/neo/turn-recording.ts';
import { planTurnTodo } from '../../../../src/lib/neo/turn-todo.ts';
import { recordWorkerBlocker } from '../../../../src/lib/neo/worker-blocker.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { afterEach, describe, expect, test } from 'bun:test';
import type { WorkAdapter, WorkStatus } from '../../../../src/lib/drivers/types.ts';
import type { JobQueueProcessor } from '../../../../src/storage/job-queue-processor.ts';
import {
  createWorkerInputDelivery,
  registerWorkerInputDelivery,
} from '../../../../src/lib/drivers/worker-input-delivery.ts';
import { createWorkVerbOperations } from '../../../../src/lib/drivers/work-operations.ts';
import { invokeOperation } from '../../../../src/lib/operations/invoke.ts';
import {
  createOperationRegistry,
  type OperationCaller,
} from '../../../../src/lib/operations/registry.ts';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { WorkDeliveryInputRepository } from '../../../../src/storage/repositories/work-delivery-input-repository.ts';
import { WorkTurnRepository } from '../../../../src/storage/repositories/work-turn-repository.ts';
import { readTurnTodoFacts } from '../../../../src/storage/repositories/work-turn-todo-worker.ts';
import {
  decideNeoAttention,
  NEO_ATTENTION_KINDS,
  renderNeoAttention,
  type NeoAttentionEvent,
} from '../../../../src/lib/neo/attention/decide.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const databases: Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});
const caller = { source: 'internal' as const, role: 'neo' as const, sessionId: 'synthetic-neo' };

function fixture(
  adapterId = 'codex-desktop',
  overrides: Partial<WorkAdapter> = {},
  recordTurnIds = false
) {
  const ref = { adapter: adapterId, id: 'synthetic-worker' };
  const db = new Database(':memory:');
  databases.push(db);
  runMigrations(db, () => {});
  createTables(db);
  let status: WorkStatus = 'running';
  let question: boolean | string = false;
  const sent: string[] = [];
  const reports: string[] = [];
  const notices: unknown[] = [];
  const reportIds = new Map<string, string>();
  let reportUnavailable = false;
  let reportReplyLost = false;
  const adapter = {
    id: ref.adapter,
    capabilities: ['send', 'steer', 'queue', 'status'],
    find: () => [],
    status: async () => ({
      ok: true,
      value: {
        ref,
        title: 'Synthetic worker',
        place: {
          machine: 'synthetic',
          name: 'Synthetic workspace',
          folder: '/tmp/synthetic-worker',
        },
        status,
        lastActivityAt: 1,
        ...(question
          ? {
              turnQuestion: {
                id: typeof question === 'string' ? question : 'synthetic-question',
                at: 1,
                text: 'Proceed?',
                actions: [],
              },
            }
          : {}),
      },
    }),
    send: async (_ref: unknown, text: string) => {
      sent.push(text);
      return {
        ok: true,
        value: {
          delivered: true,
          confirmedAt: Date.now(),
          ...(recordTurnIds ? { startedTurnId: `turn-${sent.length}` } : {}),
        },
      };
    },
    steer: async (_ref: unknown, text: string) => {
      sent.push(text);
      return { ok: true, value: { delivered: true } };
    },
    ...overrides,
  } as unknown as WorkAdapter;
  const deps = {
    adapters: () => [adapter],
    remote: {
      list: () => [],
      invoke: async (_host: string, _name: string, _input: unknown): Promise<unknown> => ({}),
    },
    daemonName: 'synthetic',
    isOpenTodo: () => true,
    acceptedTodo: () => true,
    noticeReply: () => true,
  };
  const delivery = createWorkerInputDelivery(db, deps, async (id, detail, ...rest: unknown[]) => {
    notices.push(rest[1]);
    if (reportUnavailable) throw new Error('Synthetic report receiver is unavailable');
    if (reportIds.has(id) && reportIds.get(id) !== detail) throw new Error('idempotency_conflict');
    if (!reportIds.has(id)) reports.push(detail);
    reportIds.set(id, detail);
    if (reportReplyLost) {
      reportReplyLost = false;
      throw new Error('Synthetic report response lost');
    }
  });
  const inputs = new WorkDeliveryInputRepository(db);
  const registry = createOperationRegistry([
    ...createWorkVerbOperations({
      ...deps,
      queueInput: delivery.accept,
      workInputs: recordTurnIds
        ? {
            accept: (todoId, from, target, message, notice) =>
              inputs.accept(todoId, from, target, message, Date.now(), notice),
            recordOutcome: (id, target, value) =>
              inputs.recordOutcome(
                id,
                readDriverOutcome(target, { kind: 'completed', value }),
                Date.now()
              ),
            recordFailure: (id, error) =>
              inputs.recordOutcome(id, { failure: String(error) }, Date.now()),
          }
        : undefined,
    }),
    createNeoTodoAccountsOperation({ installedPacks: () => [] } as never, gatewayFor(db)),
  ]);
  const jobs = new JobQueueRepository(db);
  const tick = async () => {
    db.prepare("UPDATE job_queue SET run_at = 0 WHERE queue = 'worker_input'").run();
    for (const job of jobs.dequeue('worker_input', 10)) await delivery.run(job);
  };
  const send = (message: string, mode?: 'steer') =>
    invokeOperation(
      registry,
      'work.send',
      { ref, notice: true, message, ...(mode ? { mode } : {}) },
      caller
    );
  return {
    db,
    remote: deps.remote,
    sent,
    reports,
    notices,
    loseNextReportReply: () => {
      reportReplyLost = true;
    },
    setReportUnavailable: (value: boolean) => {
      reportUnavailable = value;
    },
    jobs,
    send,
    tick,
    delivery,
    inputs,
    adapter,
    registry,
    ref,
    seedTodo: (id = 'synthetic-todo', askId = 'synthetic-ask') => {
      const store = new NeoAskTodoRepository(db);
      store.openMatter({
        id: askId,
        title: 'Queue follow-ups',
        request: 'Synthetic queue proof',
        sessionId: caller.sessionId,
        projectId: null,
        originMessageId: null,
        createdAt: 1,
      });
      const todo = store.addTodo(
        id,
        askId,
        {
          title: 'Synthetic todo',
          instruction: 'Original instruction',
          approvedAt: 1,
          dependsOn: [],
          named: null,
          check: null,
          doneWhen: 'Synthetic result observed',
        },
        1
      );
      const sessions = new NeoTodoSessionRepository(db);
      sessions.create(todo.id, { verb: 'start', adapter: adapterId });
      const runner = createNeoTodoRunner({
        store,
        sessions,
        write: gatewayFor(db).run.bind(gatewayFor(db)),
        invoke: (caller, name, input) => invokeOperation(registry, name, input, caller),
        packs: () => [],
        tell: async () => {},
        attend: async () => {},
        changed: () => {},
        limits: () => ({ running: 1, perGroup: 1 }),
        queueFollowUp: (todoId, message, origin, ref, continuation = true, reopen) =>
          gatewayFor(db).call(
            workerInputWrites,
            'accept',
            { todoId, message, ref, continuation },
            origin,
            caller,
            reopen
          ),
      });
      return { store, sessions, todo, runner };
    },
    setStatus: (next: WorkStatus, asks: boolean | string = false) => {
      status = next;
      question = asks;
    },
  };
}

describe.each(['codex-desktop', 'space'] as const)('work.send attribution on %s', (adapter) => {
  test.each([
    ['one binding', ['a'], false, 'a'],
    ['no binding', [], false, null],
    ['two bindings', ['a', 'b'], false, null],
    ['a later rebind', ['a'], true, 'a'],
    ['an explicit todo', ['a', 'b'], false, 'explicit'],
  ] as const)('%s assigns the delivery turn', async (_, bindings, rebind, expected) => {
    const h = fixture(adapter, {}, true);
    const { sessions } = h.seedTodo();
    for (const id of bindings) {
      h.seedTodo(id, `ask-${id}`);
      sessions.recordRef(id, h.ref, 1);
    }
    if (expected === 'explicit') {
      h.seedTodo(expected, 'ask-explicit');
      sessions.recordRef(expected, h.ref, 1);
    }

    const result = await invokeOperation(
      h.registry,
      'work.send',
      {
        ref: h.ref,
        message: 'Record this input',
        ...(expected === 'explicit' ? { todoId: expected } : { notice: true }),
      },
      caller
    );
    expect(result).toMatchObject({
      kind: 'completed',
      value: { ok: true, value: { delivered: adapter === 'space' } },
    });

    if (rebind) {
      sessions.recordRef('a', { ...h.ref, id: 'another-worker' }, 2);
      h.seedTodo('b', 'ask-b');
      sessions.recordRef('b', h.ref, 2);
    }
    h.setStatus('done');
    await h.tick();
    expect(h.sent).toHaveLength(1);
    const assigned = planTurnTodo({ id: 'turn-1', inputs: [] }, readTurnTodoFacts(h.db, h.ref));
    expect(assigned?.todo ?? null).toBe(expected);
  });

  test('a notice alone reaches an older turn through account read and catch-up', async () => {
    const h = fixture(adapter, {}, true);
    const { todo, store, sessions } = h.seedTodo();
    sessions.recordRef(todo.id, h.ref, 1);
    expect(await h.send('Record this notice')).toMatchObject({ value: { ok: true } });
    h.setStatus('done');
    await h.tick();
    h.db.prepare('DELETE FROM neo_todo_sessions WHERE todo_id = ?').run(todo.id);
    store.updateTodo(todo, { state: 'done', finishedAt: 40 }, 40);

    const turns = new WorkTurnRepository(h.db);
    for (const { ref } of h.inputs.catchUpWorkerRefs(30)) {
      await catchUpWorkerTurns(ref, {
        turns,
        read: async () => ({
          kind: 'completed',
          value: {
            ok: true,
            value: {
              turns: [
                {
                  id: 'turn-1',
                  cursor: 'turn-1',
                  startedAt: 10,
                  endedAt: 20,
                  ended: 'success',
                  inputs: [],
                  urls: [],
                  finalUrls: [],
                  complete: true,
                },
              ],
            },
          },
        }),
      });
    }
    expect(turns.list(h.ref).map(({ id }) => id)).toEqual(['turn-1']);
    expect(
      await invokeOperation(
        h.registry,
        'neo.todo.accounts',
        { since: 30, until: 50 },
        {
          source: 'rpc',
          principal: 'local',
          role: 'neo',
        }
      )
    ).toMatchObject({
      kind: 'completed',
      value: { ok: true, rows: [{ todoId: todo.id, workers: [h.ref], turns: [{ id: 'turn-1' }] }] },
    });
  });
});

describe('queued notices keep their delivery behavior', () => {
  test('closing the ask before dispatch still delivers its notice', async () => {
    const h = fixture('codex-desktop', {}, true);
    const { todo, store, sessions } = h.seedTodo();
    sessions.recordRef(todo.id, h.ref, 1);
    expect(await h.send('Deliver even after closing')).toMatchObject({
      value: { ok: true, value: { delivered: false } },
    });
    store.settleMatter(store.getMatter(todo.askId)!, 'done', 'Completed', Date.now());
    h.setStatus('done');
    await h.tick();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toContain('Deliver even after closing');
  });

  test('a queued notice does not supersede a blocker report', async () => {
    const h = fixture('codex-desktop', {}, true);
    const { todo, store, sessions } = h.seedTodo();
    sessions.recordRef(todo.id, h.ref, 1);
    const running = store.updateTodo(todo, { state: 'doing', startedAt: 1 }, 1);
    expect(
      await invokeOperation(
        h.registry,
        'work.send',
        {
          ref: h.ref,
          todoId: todo.id,
          message: 'Do the work',
        },
        caller
      )
    ).toMatchObject({ value: { ok: true } });
    h.setStatus('done');
    await h.tick();
    expect(h.sent).toHaveLength(1);
    const [dispatch] = h.inputs.list(todo.id);
    h.setStatus('running');
    expect(await h.send('A queued notice')).toMatchObject({
      value: { ok: true, value: { delivered: false } },
    });
    const at = Date.now();
    const reason = 'The synthetic service is unavailable';
    const message = `Blocked (environment): ${reason}`;
    recordWorkerBlocker(
      store,
      sessions,
      running,
      h.ref,
      dispatch!.id,
      {
        id: 'work-turn',
        at,
        message,
      },
      at,
      { kind: 'environment', reason }
    );
    expect(store.getTodo(todo.id)).toMatchObject({
      state: 'blocked',
      blockedBy: 'environment',
      report: message,
    });
    expect(h.sent).toHaveLength(1);
  });
});

describe('queued goal follow-ups', () => {
  test.each([
    [1, false],
    [2, false],
    [2, true],
  ] as const)(
    '%i refused follow-ups preserve the last settlement (newer: %s)',
    async (count, newer) => {
      const h = fixture();
      const { store, todo, sessions, runner } = h.seedTodo();
      const goals = new SessionGoalRepository(h.db);
      const goal = goals.create(
        caller.sessionId,
        {
          title: 'Read',
          doneTest: 'One receipt',
          planner: { provider: 'anthropic', model: 'sonnet', effort: 'off' },
        },
        1
      );
      const steps = new GoalStepRepository(h.db);
      await new GoalRoundRepository(h.db).place(goal.id, 'round', 2);
      await steps.create({
        id: 'step',
        goalId: goal.id,
        roundId: 'round',
        title: 'Read',
        instruction: 'Read',
        doneWhen: 'Read',
        createdAt: 3,
      });
      sessions.recordRef(todo.id, h.ref, 3);
      store.updateTodo(
        todo,
        {
          state: 'done',
          report: 'Original',
          check: { pack: 'core', kind: 'goal_step', params: { stepId: 'step', doneWhen: 'Read' } },
        },
        4
      );
      const settled = {
        status: 'settled' as const,
        working: false,
        outcome: 'done' as const,
        handoff: 'Receipt verified',
        note: '',
        settledAt: 4,
      };
      await steps.saveStatus('step', { ...settled, reportRevision: 1 }, 'neo');
      for (let n = 0; n < count; n++)
        expect(await runner.proceed(todo.id, 'Check again ' + n)).toMatchObject({ ok: true });
      await h.tick();
      const reopened = await steps.get('step');
      expect(reopened?.status).toBe('open');
      const latest = newer
        ? { ...settled, handoff: 'New receipt verified', settledAt: 5 }
        : settled;
      if (newer)
        await steps.saveStatus(
          'step',
          { ...latest, reportRevision: reopened!.reportRevision + 1 },
          'neo'
        );
      goals.update(goal, { doneTest: 'Two receipts' }, 6);
      h.setStatus('done');
      if (count > 1) {
        h.db.prepare("UPDATE job_queue SET run_at = 0 WHERE queue = 'worker_input'").run();
        await h.delivery.run(h.jobs.dequeue('worker_input', 1)[0]);
        expect(h.jobs.cleanupCompleted('worker_input', Date.now() + 1)).toBe(1);
      }
      await h.tick();
      expect(h.sent).toEqual([]);
      expect(h.inputs.list(todo.id)).toHaveLength(count);
      for (const input of h.inputs.list(todo.id))
        expect(input.outcome).toEqual({ notSent: true, failure: 'goal_preview_changed' });
      expect(await steps.get('step')).toMatchObject(latest);
    }
  );

  test('only active minutes count toward an unbound worker timeout', async () => {
    const h = fixture();
    const { store, todo } = h.seedTodo();
    const minute = 60_000;
    const start = Date.now() - 70 * minute;
    const goals = new SessionGoalRepository(h.db);
    const goal = goals.create(caller.sessionId, { title: 'Read', doneTest: 'Read' }, start);
    await new GoalStepRepository(h.db).create({
      id: 'step',
      goalId: goal.id,
      title: 'Read',
      instruction: 'Read',
      doneWhen: 'Read',
      createdAt: start,
    });
    store.updateTodo(
      todo,
      {
        check: { pack: 'core', kind: 'goal_step', params: { stepId: 'step', doneWhen: 'Read' } },
      },
      start
    );
    await h.delivery.accept(
      { todoId: todo.id, message: 'Keep this note', continuation: true },
      caller.sessionId,
      caller
    );
    h.db.prepare('UPDATE work_delivery_inputs SET accepted_at = ?').run(start);
    const paused = goals.update(goal, { status: 'paused' }, start + 10 * minute);
    await h.tick();
    expect(h.reports).toEqual([]);
    expect(h.inputs.list(todo.id)[0].outcome).toBeNull();
    const active = goals.update(paused, { status: 'active' }, start + 35 * minute);
    const again = goals.update(active, { status: 'paused' }, start + 40 * minute);
    goals.update(again, { status: 'active' }, start + 60 * minute);
    await h.tick();
    expect(h.inputs.list(todo.id)[0].outcome).toBeNull();
    h.db.prepare('UPDATE work_delivery_inputs SET accepted_at = ?').run(start - 6 * minute);
    await h.tick();
    expect(h.inputs.list(todo.id)[0].outcome).toMatchObject({
      failure: expect.stringContaining('did not start'),
      notSent: true,
    });
    expect(h.reports).toHaveLength(1);
    for (const status of ['archived', 'completed'] as const) {
      await h.delivery.accept(
        { todoId: todo.id, message: status, continuation: true },
        caller.sessionId,
        caller
      );
      goals.update(goals.get(goal.id)!, { status }, Date.now());
      await h.tick();
      expect(
        h.inputs.list(todo.id).find((input) => input.message === status)?.outcome
      ).toMatchObject({
        failure: 'The goal has ended.',
        notSent: true,
      });
    }
  });

  test.each(['paused', 'archived', 'revised'])('%s before delivery', async (status) => {
    const h = fixture();
    const { store, todo, sessions } = h.seedTodo();
    const goals = new SessionGoalRepository(h.db);
    const goal = goals.create(
      caller.sessionId,
      {
        title: 'Check',
        doneTest: 'Invoice paid',
        planner: { provider: 'anthropic', model: 'sonnet', effort: 'off' },
      },
      1
    );
    await new GoalRoundRepository(h.db).place(goal.id, 'round', 2);
    await new GoalStepRepository(h.db).create({
      id: 'step',
      goalId: goal.id,
      roundId: 'round',
      title: 'Read',
      instruction: 'Read',
      doneWhen: 'Read',
      createdAt: 3,
    });
    sessions.recordRef(todo.id, h.ref, 3);
    store.updateTodo(
      todo,
      {
        state: 'doing',
        check: { pack: 'core', kind: 'goal_step', params: { stepId: 'step', doneWhen: 'Read' } },
      },
      3
    );
    await h.delivery.accept(
      { todoId: todo.id, ref: h.ref, message: 'Continue', continuation: true },
      caller.sessionId,
      caller
    );
    await h.tick();
    const changed = goals.update(
      goal,
      status === 'revised'
        ? { doneTest: 'Updated' }
        : { status: status === 'paused' ? 'paused' : 'archived' },
      4
    );
    h.setStatus('done');
    await h.tick();
    expect(h.sent).toEqual([]);
    if (status === 'paused') {
      h.setStatus('needs_you');
      await h.tick();
      expect(h.reports).toEqual([]);
      h.setStatus('done');
      goals.update(changed, { status: 'active' }, 5);
      await h.tick();
      await h.tick();
      expect(h.sent).toEqual(['Continue']);
    } else {
      expect(h.jobs.listJobs({ queue: 'worker_input' })[0].status).toBe('completed');
      expect(h.reports).toHaveLength(1);
    }
  });
});

describe('durable worker follow-ups', () => {
  test('busy worker follow-up is kept and delivered after the turn', async () => {
    const h = fixture();
    const accepted = await h.send('Keep this exact follow-up');
    expect(accepted).toMatchObject({
      kind: 'completed',
      value: { ok: true, value: { delivered: false, inputId: expect.any(String) } },
    });
    h.db.prepare('UPDATE work_delivery_inputs SET accepted_at = ?').run(Date.now() - 60_001);
    await h.tick();
    expect(h.sent).toEqual([]);
    expect(h.reports).toEqual([]);
    expect(h.db.prepare('SELECT message, outcome FROM work_delivery_inputs').get()).toEqual({
      message: 'Keep this exact follow-up',
      outcome: null,
    });
    h.setStatus('done');
    await h.tick();
    expect(h.sent.join('\n')).toContain('Keep this exact follow-up');
    expect(h.jobs.listJobs({ queue: 'worker_input' })[0].status).toBe('completed');
  });

  test('a busy input waits for the driver refresh cadence before another status read', async () => {
    let reads = 0;
    const h = fixture('codex-desktop', {
      status: async () => {
        reads++;
        return { ok: false, reason: 'unreachable', detail: 'Synthetic receiver is offline' };
      },
    });
    await h.send('Retained follow-up');
    const before = Date.now();
    await h.tick();
    const readsAfterWait = reads;
    expect(h.jobs.listJobs({ queue: 'worker_input' })[0].runAt).toBeGreaterThanOrEqual(
      before + 60_000
    );
    expect(h.jobs.dequeue('worker_input', 1)).toEqual([]);
    expect(reads).toBe(readsAfterWait);
  });

  const busyAfterOwnDelivery = [
    ['a running turn', { status: 'running' }],
    [
      'a turn being confirmed',
      { reason: 'busy', detail: 'The Codex thread state is being confirmed; read it again.' },
    ],
  ] as const;

  test.each(busyAfterOwnDelivery)(
    'the next input behind our own delivery retries in seconds during %s',
    async (_name, busy) => {
      let delivered = false;
      const h = fixture('codex-desktop', {
        status: async (ref) => {
          if (delivered && 'reason' in busy) return { ok: false, ...busy };
          return {
            ok: true,
            value: {
              ref,
              title: 'Synthetic worker',
              place: { machine: 'synthetic', name: 'Synthetic', folder: '/tmp/synthetic-worker' },
              status: delivered ? 'running' : 'done',
              lastActivityAt: 1,
            },
          };
        },
        send: async () => {
          delivered = true;
          return { ok: true, value: { delivered: true, confirmedAt: Date.now() } };
        },
      });
      await h.send('First of the batch');
      await h.send('Second of the batch');
      await h.send('Third of the batch');
      const step = async () => {
        for (const job of h.jobs.dequeue('worker_input', 1)) await h.delivery.run(job);
      };
      const nextPending = () => {
        const { id } = h.db
          .prepare("SELECT id FROM job_queue WHERE status = 'pending' ORDER BY created_at, rowid")
          .get() as { id: string };
        return h.jobs.getJob(id)!;
      };
      h.db.prepare('UPDATE job_queue SET run_at = ? WHERE status = ?').run(Date.now(), 'pending');
      await step();
      expect(delivered).toBe(true);
      h.db
        .prepare(
          "UPDATE job_queue SET run_at = ? WHERE queue = 'worker_input' AND status = 'pending'"
        )
        .run(Date.now() + 60_000);
      h.db.prepare('UPDATE job_queue SET run_at = 0 WHERE id = ?').run(nextPending().id);
      const before = Date.now();
      await step();
      expect(nextPending().runAt).toBeLessThanOrEqual(Date.now() + 5_000);
      expect(nextPending().runAt).toBeGreaterThan(before);
      h.db
        .prepare('UPDATE work_delivery_inputs SET observed_at = ? WHERE observed_at IS NOT NULL')
        .run(Date.now() - 120_001);
      h.db.prepare('UPDATE job_queue SET run_at = 0 WHERE id = ?').run(nextPending().id);
      const later = Date.now();
      await step();
      expect(nextPending().runAt).toBeGreaterThanOrEqual(later + 60_000);
    }
  );

  test('a delivery wakes the next input queued for the same worker', async () => {
    const h = fixture();
    h.setStatus('done');
    await h.send('First of the batch');
    await h.send('Second of the batch');
    const [first, second] = h.db
      .prepare('SELECT id FROM job_queue ORDER BY created_at, rowid')
      .all() as { id: string }[];
    h.db
      .prepare('UPDATE job_queue SET run_at = ? WHERE id = ?')
      .run(Date.now() + 60_000, second.id);
    for (const job of h.jobs.dequeue('worker_input', 1)) await h.delivery.run(job);
    expect(h.jobs.getJob(first.id)?.status).toBe('completed');
    expect(h.jobs.getJob(second.id)?.runAt).toBeLessThanOrEqual(Date.now() + 5_000);
  });

  test('retrying the same answer reports a persistent refusal once', async () => {
    const h = fixture();
    h.setStatus('needs_you');
    for (let attempt = 0; attempt < 2; attempt++) {
      await h.delivery.accept(
        { ref: h.ref, message: 'The same human answer', idempotencyKey: 'synthetic-answer' },
        'session:synthetic-neo',
        caller
      );
      await h.tick();
    }
    expect(h.db.prepare('SELECT COUNT(*) AS count FROM work_delivery_inputs').get()).toEqual({
      count: 2,
    });
    expect(h.reports).toEqual(['needs_you: its session is waiting on the human.']);
    expect(
      h.jobs.listJobs({ queue: 'worker_input' }).every((job) => job.status === 'completed')
    ).toBe(true);
    expect(h.sent).toEqual([]);
  });

  test('dispatcher contention retries promptly and preserves the prior worker wait reason', async () => {
    let enter = () => {};
    let release = () => {};
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = fixture('codex-desktop', {
      status: async () => {
        enter();
        await blocked;
        return { ok: false, reason: 'unreachable', detail: 'Synthetic receiver is offline' };
      },
    });
    await h.delivery.accept(
      { ref: h.ref, message: 'First worker input' },
      'session:synthetic-neo',
      caller
    );
    await h.delivery.accept(
      { ref: { ...h.ref, id: 'synthetic-second-worker' }, message: 'Second worker input' },
      'session:synthetic-neo',
      caller
    );
    const [first, second] = h.jobs.dequeue('worker_input', 2);
    h.db
      .prepare('UPDATE job_queue SET error = ? WHERE id = ?')
      .run('Synthetic prior worker wait', second.id);
    const delivering = h.delivery.run(first);
    try {
      await entered;
      await h.delivery.run(second);
      const waiting = h.jobs.getJob(second.id)!;
      expect(waiting).toMatchObject({
        status: 'pending',
        retryCount: 0,
        error: 'Synthetic prior worker wait',
      });
      expect(waiting.runAt - Date.now()).toBeLessThanOrEqual(1000);
      expect(waiting.runAt).toBeGreaterThan(Date.now());
      expect(h.sent).toEqual([]);
    } finally {
      release();
      await delivering;
    }
  });

  test.each([false, true])(
    'exhausted infrastructure retries retain and report the input, dispatched=%s',
    async (dispatched) => {
      const h = fixture();
      await h.send('Retain the exhausted input');
      let dead = h.jobs.listJobs({ queue: 'worker_input' })[0];
      for (let attempt = 0; attempt <= dead.maxRetries; attempt++) {
        h.db.prepare('UPDATE job_queue SET run_at = 0 WHERE id = ?').run(dead.id);
        const claimed = h.jobs.dequeue('worker_input', 1)[0];
        if (dispatched)
          h.db
            .prepare(
              "UPDATE job_queue SET payload = json_set(payload, '$.dispatched', json('true')) WHERE id = ?"
            )
            .run(dead.id);
        dead = h.jobs.fail(claimed.id, 'Synthetic gateway watchdog failure', claimed.claimToken)!;
      }
      expect(dead.status).toBe('dead');
      let onDead: ((job: typeof dead) => void) | undefined;
      registerWorkerInputDelivery(
        {
          register: (_queue, _handler, options) => {
            onDead = options?.onDead;
          },
        } as JobQueueProcessor,
        h.delivery
      );
      expect(typeof onDead).toBe('function');
      h.setReportUnavailable(true);
      onDead!(dead);
      const deadline = Date.now() + 2000;
      while (h.jobs.getJob(dead.id)?.status === 'dead' && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 10));
      const row = () =>
        h.db.prepare('SELECT message, outcome FROM work_delivery_inputs').get() as {
          message: string;
          outcome: string;
        };
      expect(row().message).toBe('Retain the exhausted input');
      expect(JSON.parse(row().outcome)).toMatchObject({
        failure: expect.stringContaining('Synthetic gateway watchdog failure'),
        ...(!dispatched ? { notSent: true } : {}),
      });
      if (dispatched) expect(JSON.parse(row().outcome).notSent).toBeUndefined();
      await h.tick();
      expect(h.jobs.getJob(dead.id)?.status).toBe('pending');
      expect(h.reports).toEqual([]);
      h.setReportUnavailable(false);
      await h.tick();
      await h.tick();
      expect(h.jobs.getJob(dead.id)?.status).toBe('completed');
      expect(h.reports).toHaveLength(1);
      expect(h.sent).toEqual([]);
    }
  );

  test.each(['todo', 'blocked'] as const)(
    'a pre-start %s follow-up waiting for a busy worker sends no blocked report',
    async (state) => {
      const h = fixture();
      const { todo, store, runner } = h.seedTodo();
      await runner.proceed(todo.id, 'Retain the unbound follow-up');
      store.updateTodo(store.getTodo(todo.id)!, { state }, Date.now());
      await h.tick();
      expect(h.reports).toEqual([]);
      h.db.prepare('UPDATE work_delivery_inputs SET accepted_at = ?').run(Date.now() - 60_001);
      await h.tick();
      await h.tick();
      expect(h.reports).toEqual([]);
      expect(h.jobs.listJobs({ queue: 'worker_input' })[0]).toMatchObject({
        status: 'pending',
        retryCount: 0,
      });
      expect(h.db.prepare('SELECT message, outcome FROM work_delivery_inputs').get()).toEqual({
        message: 'Retain the unbound follow-up',
        outcome: null,
      });
      expect(h.sent).toEqual([]);
    }
  );

  test('continue delivers immediately to a running Space task', async () => {
    const h = fixture('space');
    const { todo, sessions, store, runner } = h.seedTodo();
    sessions.recordRef(todo.id, h.ref, Date.now());
    store.updateTodo(todo, { state: 'doing', startedAt: Date.now() }, Date.now());
    expect(await runner.proceed(todo.id, 'Continue the running Space task')).toMatchObject({
      ok: true,
    });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toContain('Continue the running Space task');
    expect(h.jobs.listJobs({ queue: 'worker_input' })).toEqual([]);
  });

  test.each(['start', 'send'] as const)(
    'continue preserves the pre-start Space %s result',
    async (verb) => {
      const h = fixture('space');
      const { todo, sessions, runner } = h.seedTodo();
      sessions.create(
        todo.id,
        verb === 'start' ? { verb, adapter: 'space' } : { verb, ref: h.ref }
      );
      expect(await runner.proceed(todo.id, 'Continue once available')).toMatchObject({
        ok: true,
        records: [expect.stringContaining('not_started:')],
      });
      expect(h.jobs.listJobs({ queue: 'worker_input' })).toEqual([]);
      expect(h.sent).toEqual([]);
    }
  );

  test.each([false, true])(
    'a pre-start todo send binds through the initial scheduler, existingInstruction=%s',
    async (existingInstruction) => {
      const h = fixture();
      const { todo, store, sessions, runner } = h.seedTodo();
      if (!existingInstruction) store.updateTodo(todo, { instruction: null }, Date.now());
      const accepted = await invokeOperation(
        h.registry,
        'work.send',
        {
          ref: h.ref,
          todoId: todo.id,
          message: 'New pre-start message',
        },
        caller
      );
      expect(accepted).toMatchObject({
        value: { ok: true, value: { delivered: false, inputId: expect.any(String) } },
      });
      expect(sessions.get(todo.id)).toEqual({
        verb: 'send',
        ref: h.ref,
        preparationParameters: {},
      });
      expect(store.getTodo(todo.id)?.instruction).toBe(
        existingInstruction ? 'Original instruction' : 'New pre-start message'
      );
      h.db.prepare('UPDATE work_delivery_inputs SET accepted_at = ?').run(Date.now() - 60_001);
      await h.tick();
      expect(h.reports).toEqual([]);
      await runner.start(todo.id);
      expect(store.getTodo(todo.id)?.state).toBe('todo');
      expect(h.sent).toEqual([]);
      h.setStatus('done');
      expect(await runner.start(todo.id)).toMatchObject({ ok: true });
      await h.tick();
      await h.tick();
      await h.tick();
      expect(sessions.readRef(todo.id)).toEqual(h.ref);
      expect(store.getTodo(todo.id)?.state).toBe('doing');
      expect(h.sent).toHaveLength(existingInstruction ? 2 : 1);
      expect(h.sent[0]).toContain(
        existingInstruction ? 'Original instruction' : 'New pre-start message'
      );
      if (existingInstruction) expect(h.sent[1]).toContain('New pre-start message');
      expect(
        h.jobs.listJobs({ queue: 'worker_input' }).every((job) => job.status === 'completed')
      ).toBe(true);
    }
  );

  test('a changed failure on the same answer notifies Neo and settles the retry', async () => {
    let closed = false;
    const h = fixture('codex-desktop', {
      status: async () =>
        closed
          ? { ok: false, reason: 'not_open', detail: 'Synthetic worker is closed' }
          : {
              ok: true,
              value: {
                ref: { adapter: 'codex-desktop', id: 'synthetic-worker' },
                title: 'Synthetic worker',
                place: { machine: 'synthetic', name: 'Synthetic workspace' },
                status: 'needs_you',
                lastActivityAt: 1,
              },
            },
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      await h.delivery.accept(
        { ref: h.ref, message: 'The same human answer', idempotencyKey: 'synthetic-answer' },
        'session:synthetic-neo',
        caller
      );
      await h.tick();
      closed = true;
    }
    expect(h.reports).toEqual([
      'needs_you: its session is waiting on the human.',
      'Synthetic worker is closed',
    ]);
    expect(
      h.jobs.listJobs({ queue: 'worker_input' }).every((job) => job.status === 'completed')
    ).toBe(true);
    await h.tick();
    expect(h.reports).toHaveLength(2);
    expect(h.sent).toEqual([]);
  });

  test('an unkeyed waiting notice recovers after a lost reply and changed detail', async () => {
    let detail = 'Synthetic first transport error';
    const h = fixture('codex-desktop', {
      status: async () => ({ ok: false, reason: 'unreachable', detail }),
    });
    await h.send('Retain the changing wait');
    h.loseNextReportReply();
    await h.tick();
    expect(h.reports).toEqual(['Synthetic first transport error']);
    expect(h.jobs.listJobs({ queue: 'worker_input' })[0].payload.waitReported).toBeUndefined();
    detail = 'Synthetic second transport error';
    await h.tick();
    expect(h.reports).toEqual([
      'Synthetic first transport error',
      'Synthetic second transport error',
    ]);
    expect(h.jobs.listJobs({ queue: 'worker_input' })[0]).toMatchObject({
      status: 'pending',
      retryCount: 0,
      payload: { waitReported: true },
    });
    await h.tick();
    expect(h.reports).toHaveLength(2);
    expect(h.sent).toEqual([]);
    expect(h.db.prepare('SELECT message, outcome FROM work_delivery_inputs').get()).toEqual({
      message: 'Retain the changing wait',
      outcome: null,
    });
  });

  test('question-stop answer is delivered immediately', async () => {
    const h = fixture();
    h.setStatus('needs_you', true);
    await h.send('Yes, proceed');
    await h.tick();
    expect(h.sent.join('\n')).toContain('Yes, proceed');
  });

  test('a follow-up waits while the worker holds a permission request', async () => {
    const h = fixture();
    h.setStatus('needs_you', 'permission:1:7');
    await h.send('Also update the docs');
    await h.tick();
    expect(h.sent).toEqual([]);
    expect(h.reports).toEqual([]);
    h.setStatus('done');
    await h.tick();
    expect(h.sent.join('\n')).toContain('Also update the docs');
  });

  test('an approve answer reaches a worker holding a permission request', async () => {
    const h = fixture();
    h.setStatus('needs_you', 'permission:1:7');
    await h.send('approve');
    await h.tick();
    expect(h.sent.join('\n')).toContain('approve');
  });

  test('steer is still immediate', async () => {
    const h = fixture();
    await h.send('Correct the current turn', 'steer');
    expect(h.sent.join('\n')).toContain('Correct the current turn');
    expect(h.jobs.listJobs({ queue: 'worker_input' })).toEqual([]);
  });

  test('two different follow-ups retain their order and do not expire while waiting', async () => {
    const h = fixture();
    await h.send('First follow-up');
    await h.send('Second follow-up');
    await h.tick();
    expect(new WorkDeliveryInputRepository(h.db).due(Date.now() + 60_000)).toEqual([]);
    h.setStatus('done');
    await h.tick();
    await h.tick();
    expect(h.sent).toHaveLength(2);
    expect(h.sent[0]).toContain('First follow-up');
    expect(h.sent[1]).toContain('Second follow-up');
  });
  test('a live human prompt is refused and the input is retained', async () => {
    const h = fixture();
    h.setStatus('needs_you');
    await h.send('This cannot answer a permission prompt');
    await h.tick();
    expect(h.sent).toEqual([]);
    expect(h.reports).toHaveLength(1);
    expect(h.db.prepare('SELECT message, outcome FROM work_delivery_inputs').get()).toMatchObject({
      message: 'This cannot answer a permission prompt',
      outcome: expect.stringContaining('needs_you'),
    });
  });

  test('a dispatched input recovered without confirmation is reported once and never replayed', async () => {
    const h = fixture();
    h.setStatus('done');
    await h.send('Keep the uncertain original');
    const job = h.jobs.dequeue('worker_input', 1)[0];
    h.db
      .prepare(
        "UPDATE job_queue SET payload = json_set(payload, '$.dispatched', json('true')) WHERE id = ?"
      )
      .run(job.id);
    h.jobs.requeueWaiting(job.id, 0, job.claimToken!);
    await h.tick();
    await h.tick();
    expect(h.sent).toEqual([]);
    expect(h.reports).toHaveLength(1);
    expect(h.reports[0]).toContain('may not have reached');
    expect(h.db.prepare('SELECT message FROM work_delivery_inputs').get()).toEqual({
      message: 'Keep the uncertain original',
    });
  });

  test('input acceptance rolls back when inserting its job fails', async () => {
    const h = fixture();
    h.db.exec(
      "CREATE TRIGGER reject_worker_input BEFORE INSERT ON job_queue WHEN NEW.queue = 'worker_input' BEGIN SELECT RAISE(ABORT, 'synthetic acceptance failure'); END"
    );
    const result = await h.send('Must not be partially accepted');
    expect(result).toMatchObject({ kind: 'failed' });
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM work_delivery_inputs').get()).toEqual({ n: 0 });
    expect(h.sent).toEqual([]);
  });

  test.each(['codex-desktop', 'claude-desktop', 'claude-code', 'hyperneo'])(
    '%s waits only while running or queued',
    async (adapter) => {
      const h = fixture(adapter);
      h.setStatus('queued');
      await h.send('Retain this follow-up');
      await h.tick();
      expect(h.sent).toEqual([]);
      h.setStatus('done');
      await h.tick();
      expect(h.sent).toHaveLength(1);
    }
  );

  test.each(['start', 'send'] as const)(
    'paired %s holds follow-ups until the original instruction and current turn finish',
    async (verb) => {
      const h = fixture();
      const { todo, sessions, runner, store } = h.seedTodo();
      const ref = { ...h.ref, daemon: 'peer' };
      sessions.create(
        todo.id,
        verb === 'start'
          ? {
              verb,
              adapter: ref.adapter,
              place: { daemon: ref.daemon, machine: 'peer', name: 'Project' },
            }
          : { verb, ref },
        true
      );
      const received: string[] = [];
      h.remote.invoke = async (host, name, input) => {
        expect(host).toBe(ref.daemon);
        expect((input as { ref: unknown }).ref).toEqual(h.ref);
        if (name === 'work.status') return h.adapter.status!(h.ref);
        expect(name).toBe('work.send');
        received.push((input as { message: string }).message);
        return { ok: true, value: { delivered: true, confirmedAt: Date.now() } };
      };
      expect(await runner.proceed(todo.id, 'Early note')).toMatchObject({
        ok: true,
        records: [expect.stringContaining('queued:')],
      });
      await h.tick();
      sessions.recordRef(todo.id, ref);
      store.updateTodo(todo, { state: 'doing' }, Date.now());
      await h.tick();
      expect(received).toEqual([]);
      await h.delivery.accept(
        { todoId: todo.id, ref, message: 'Original instruction' },
        caller.sessionId,
        caller
      );
      await h.tick();
      expect(received).toEqual([]);
      h.setStatus('done');
      await h.tick();
      expect(received).toHaveLength(1);
      h.setStatus('running');
      expect(await runner.proceed(todo.id, 'Later note')).toMatchObject({
        ok: true,
        records: [expect.stringContaining('queued:')],
      });
      await h.tick();
      expect(received).toHaveLength(1);
      h.setStatus('done');
      await h.tick();
      await h.tick();
      expect(received).toEqual(
        ['Original instruction', 'Early note', 'Later note'].map((text) =>
          expect.stringContaining(text)
        )
      );
      expect(h.sent).toEqual([]);
      expect(h.reports).toEqual([]);
      expect(sessions.readRef(todo.id)).toMatchObject(ref);
    }
  );

  test('a follow-up saved before startup follows the original instruction after binding', async () => {
    const h = fixture();
    const { todo, sessions, runner } = h.seedTodo();
    h.setStatus('done');
    const accepted = await runner.proceed(todo.id, 'Follow-up before startup');
    expect(accepted).toMatchObject({ ok: true, records: [expect.stringContaining('queued:')] });
    await h.tick();
    expect(h.sent).toEqual([]);
    sessions.recordRef(todo.id, h.ref);
    await h.delivery.accept(
      { todoId: todo.id, ref: h.ref, message: 'Original instruction' },
      'neo:synthetic-neo',
      caller
    );
    await h.tick();
    await h.tick();
    await h.tick();
    expect(h.sent).toHaveLength(2);
    expect(h.sent[0]).toContain('Original instruction');
    expect(h.sent[1]).toContain('Follow-up before startup');
  });
  test('a follow-up for a todo that never starts fails and reaches Neo after the start window', async () => {
    const h = fixture();
    const { todo, runner } = h.seedTodo();
    h.setStatus('done');
    await runner.proceed(todo.id, 'Follow-up for a todo that never starts');
    await h.tick();
    expect(h.notices).toEqual([]);
    h.db.prepare('UPDATE work_delivery_inputs SET accepted_at = accepted_at - ?').run(31 * 60_000);
    await h.tick();
    const [input] = new WorkDeliveryInputRepository(h.db).list(todo.id);
    expect(input.outcome).toMatchObject({
      failure: expect.stringContaining('did not start'),
      notSent: true,
    });
    expect(h.sent).toEqual([]);
    expect(h.notices).toEqual([
      expect.objectContaining({
        kind: 'todo.input_failed',
        subject: { type: 'todo', id: todo.id },
      }),
    ]);
    expect(h.jobs.dequeue('worker_input', 10)).toEqual([]);
  });
  test('continue keeps the current report until its saved follow-up is dispatched', async () => {
    const h = fixture();
    const { todo, sessions, store, runner } = h.seedTodo();
    sessions.recordRef(todo.id, h.ref, 1);
    store.updateTodo(
      todo,
      { state: 'doing', report: 'Retained earlier report', evidence: 'Earlier evidence' },
      Date.now()
    );
    const accepted = await runner.proceed(todo.id, 'Continue the same todo');
    expect(accepted).toMatchObject({ ok: true, records: [expect.stringContaining('queued:')] });
    await h.tick();
    expect(store.getTodo(todo.id)?.report).toBe('Retained earlier report');
    expect(h.sent).toEqual([]);
    h.setStatus('done');
    await h.tick();
    expect(h.sent).toHaveLength(1);
    expect(store.getTodo(todo.id)?.report).toBeNull();
  });

  test('continue refuses a live human prompt before accepting an input', async () => {
    const h = fixture();
    const { todo, sessions, store, runner } = h.seedTodo();
    sessions.recordRef(todo.id, h.ref, 1);
    store.updateTodo(todo, { state: 'doing' }, Date.now());
    h.setStatus('needs_you');
    const result = await runner.proceed(todo.id, 'Cannot answer this live prompt');
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('needs_you') });
    expect(h.jobs.listJobs({ queue: 'worker_input' })).toEqual([]);
  });
  test('unreachable status retains the input and reason without spending retries', async () => {
    const h = fixture('codex-desktop', {
      status: async () => ({
        ok: false,
        reason: 'unreachable',
        detail: 'Synthetic receiver is offline',
      }),
    });
    await h.send('Wait for this receiver');
    await h.tick();
    await h.tick();
    expect(h.sent).toEqual([]);
    expect(h.jobs.listJobs({ queue: 'worker_input' })[0]).toMatchObject({
      status: 'pending',
      retryCount: 0,
      error: 'Synthetic receiver is offline',
    });
  });

  test('an unsupported status fails the head input so later inputs are not blocked', async () => {
    let supported = false;
    const h = fixture('codex-desktop', {
      status: async () =>
        supported
          ? {
              ok: true,
              value: {
                ref: { adapter: 'codex-desktop', id: 'synthetic-worker' },
                title: 'Synthetic worker',
                place: { machine: 'synthetic', name: 'Synthetic workspace' },
                status: 'done',
                lastActivityAt: 1,
              },
            }
          : { ok: false, reason: 'unsupported', detail: 'Synthetic status path is unsupported' },
    });
    await h.send('First input');
    await h.tick();
    expect(h.reports).toEqual(['Synthetic status path is unsupported']);
    expect(h.sent).toEqual([]);
    expect(
      h.db.prepare('SELECT outcome FROM work_delivery_inputs').get() as { outcome: string }
    ).toMatchObject({ outcome: expect.stringContaining('Synthetic status path is unsupported') });
    supported = true;
    await h.send('Second input');
    await h.tick();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toStartWith('Second input');
  });

  test.each(['unreachable', 'unknown'] as const)(
    'an input for an %s worker is kept and its reason is reported once',
    async (state) => {
      let recovered = false;
      const h = fixture('codex-desktop', {
        status: async () =>
          recovered
            ? {
                ok: true,
                value: {
                  ref: { adapter: 'codex-desktop', id: 'synthetic-worker' },
                  title: 'Synthetic worker',
                  place: { machine: 'synthetic', name: 'Synthetic workspace' },
                  status: 'done',
                  lastActivityAt: 1,
                },
              }
            : state === 'unreachable'
              ? { ok: false, reason: 'unreachable', detail: 'Synthetic receiver is offline' }
              : ({ ok: true, value: {} } as never),
      });
      await h.send('Retain this waiting input');
      h.setReportUnavailable(true);
      await h.tick();
      expect(h.reports).toEqual([]);
      h.setReportUnavailable(false);
      await h.tick();
      expect(h.reports).toEqual([
        state === 'unreachable' ? 'Synthetic receiver is offline' : 'Worker status is unavailable.',
      ]);
      await h.tick();
      expect(h.reports).toHaveLength(1);
      expect(h.sent).toEqual([]);
      expect(h.jobs.listJobs({ queue: 'worker_input' })[0]).toMatchObject({
        status: 'pending',
        retryCount: 0,
      });
      expect(h.db.prepare('SELECT message, outcome FROM work_delivery_inputs').get()).toMatchObject(
        {
          message: 'Retain this waiting input',
          outcome: null,
        }
      );
      recovered = true;
      await h.tick();
      expect(h.sent).toHaveLength(1);
      expect(h.reports).toHaveLength(1);
    }
  );

  test('work.queue retains an input and releases it through ordinary send after the turn', async () => {
    const h = fixture('codex-desktop', {
      queue: async () => {
        throw new Error('Unexpected native queue submission');
      },
    });
    const result = await invokeOperation(
      h.registry,
      'work.queue',
      { ref: h.ref, notice: true, message: 'Queued through the daemon' },
      caller
    );
    expect(result).toMatchObject({
      value: { ok: true, value: { delivered: false, inputId: expect.any(String) } },
    });
    await h.tick();
    expect(h.sent).toEqual([]);
    h.setStatus('done');
    await h.tick();
    expect(h.sent).toHaveLength(1);
  });
  test('continue can reopen a completed todo after its accepted follow-up is dispatched', async () => {
    const h = fixture();
    const { todo, sessions, store, runner } = h.seedTodo();
    sessions.recordRef(todo.id, h.ref, 1);
    store.updateTodo(todo, { state: 'done', report: 'Previous result' }, Date.now());
    h.setStatus('done');
    expect(await runner.proceed(todo.id, 'One more change')).toMatchObject({ ok: true });
    expect(store.getTodo(todo.id)?.state).toBe('done');
    await h.tick();
    expect(h.sent).toHaveLength(1);
    expect(store.getTodo(todo.id)?.state).toBe('doing');
  });
  test('a deferred native refusal is retained and reported to Neo', async () => {
    let attempts = 0;
    const h = fixture('claude-desktop', {
      send: async () => {
        attempts++;
        return { ok: false, reason: 'claude_cli_login_expired', detail: 'Synthetic login expired' };
      },
    });
    h.setStatus('done');
    await h.send('Refused native input');
    await h.tick();
    expect(h.reports).toEqual(['claude_cli_login_expired: Synthetic login expired']);
    expect(h.jobs.listJobs({ queue: 'worker_input' })[0].status).toBe('completed');
    expect(h.db.prepare('SELECT message, outcome FROM work_delivery_inputs').get()).toMatchObject({
      message: 'Refused native input',
      outcome: expect.stringContaining('claude_cli_login_expired'),
    });
    await h.tick();
    expect(attempts).toBe(1);
  });

  test.each(['prompt', 'interrupted', 'throw'] as const)(
    'a %s failure survives unavailable reporting and is reported after recovery',
    async (failure) => {
      let attempts = 0;
      const h = fixture(
        'codex-desktop',
        failure === 'throw'
          ? {
              send: async () => {
                attempts++;
                throw new Error('Synthetic transport disconnected');
              },
            }
          : {}
      );
      h.setReportUnavailable(true);
      h.setStatus(failure === 'prompt' ? 'needs_you' : 'done');
      await h.send('Retain failed input');
      if (failure === 'interrupted') {
        const job = h.jobs.dequeue('worker_input', 1)[0];
        h.db
          .prepare(
            "UPDATE job_queue SET payload = json_set(payload, '$.dispatched', json('true')) WHERE id = ?"
          )
          .run(job.id);
        h.jobs.requeueWaiting(job.id, 0, job.claimToken!);
      }
      await h.tick();
      const retained = h.db.prepare('SELECT message, outcome FROM work_delivery_inputs').get();
      expect(retained).toMatchObject({
        message: 'Retain failed input',
        outcome: expect.any(String),
      });
      expect(h.jobs.listJobs({ queue: 'worker_input' })[0]).toMatchObject({
        status: 'pending',
        retryCount: 0,
      });
      await h.tick();
      expect(h.jobs.listJobs({ queue: 'worker_input' })[0]).toMatchObject({
        status: 'pending',
        retryCount: 0,
      });
      h.setReportUnavailable(false);
      h.setStatus('done');
      await h.tick();
      await h.tick();
      expect(h.reports).toHaveLength(1);
      expect(h.sent).toEqual([]);
      expect(attempts).toBe(failure === 'throw' ? 1 : 0);
      expect(h.jobs.listJobs({ queue: 'worker_input' })[0].status).toBe('completed');
      expect(h.db.prepare('SELECT message, outcome FROM work_delivery_inputs').get()).toEqual(
        retained
      );
    }
  );
});

describe('a refused daemon follow-up reaches Neo through attention', () => {
  const refusal =
    'unsupported: Claude receiver permission mode is unknown; no inbox message was sent.';
  test.each([
    ['doing', { value: { level: 2, step: 0 } }],
    ['done', { reason: 'its todo is finished' }],
  ] as const)('on a %s todo it names the todo and worker', async (state, expected) => {
    const h = fixture('codex-desktop', {
      status: async () => ({ ok: false, reason: 'unsupported', detail: refusal }),
    });
    const { todo, sessions, store } = h.seedTodo();
    sessions.recordRef(todo.id, h.ref, 1);
    store.updateTodo(todo, { state }, Date.now());
    await h.delivery.accept(
      { todoId: todo.id, ref: h.ref, message: 'Your check passed', continuation: true },
      'session:synthetic-neo',
      caller
    );
    await h.tick();
    expect(h.sent).toEqual([]);
    const notice = h.notices[0] as NeoAttentionEvent;
    expect(notice.subject).toEqual({ type: 'todo', id: todo.id });
    expect(
      decideNeoAttention(
        notice,
        { covered: false, latestReportAt: null },
        Date.now(),
        NEO_ATTENTION_KINDS
      )
    ).toEqual(expected);
    const line = renderNeoAttention(notice, NEO_ATTENTION_KINDS);
    expect(line).toContain('codex-desktop synthetic-worker');
    expect(line).toContain(refusal);
  });
});

describe('a refused input the daemon queued without a todo', () => {
  const refusal = {
    ok: false,
    reason: 'not_open',
    detail: 'not_open: Session synthetic is archived.',
  } as const;
  const refused = async (input: Record<string, unknown>, sender: OperationCaller = caller) => {
    const h = fixture('codex-desktop', { status: async () => refusal });
    await invokeOperation(h.registry, 'work.send', { ref: h.ref, notice: true, ...input }, sender);
    await h.tick();
    expect(h.sent).toEqual([]);
    return h.reports;
  };

  test('as a pull request notice never reaches Neo', async () => {
    expect(
      await refused(
        { message: 'synthetic/repo#1 "Old" was merged on head abc1234.', idempotencyKey: 'pr-1' },
        { ...caller, quietRefusal: true as const }
      )
    ).toEqual([]);
  });

  test('as a request reply still reaches Neo', async () => {
    expect(
      await refused({ message: 'Your awaited answer', idempotencyKey: 'neo-request-reply:t1' })
    ).toEqual([refusal.detail]);
  });
});
