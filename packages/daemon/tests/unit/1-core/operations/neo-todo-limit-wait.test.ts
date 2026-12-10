import { afterEach, describe, expect, test } from 'bun:test';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { DriverHealth } from '@hyperneo/shared/types/settings';
import { planLimitedTodo } from '../../../../src/lib/neo/todo-limit.ts';
import { createNeoTodoRunner } from '../../../../src/lib/neo/todo-runner.ts';
import type { OperationOutcome } from '../../../../src/lib/operations/invoke.ts';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { SettingsRepository } from '../../../../src/storage/repositories/settings-repository.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const NOW = 1_000_000;
const LIMIT = "You've hit your weekly limit · resets 8am (America/New_York)";
const health = (limitedUntil?: number): DriverHealth => ({
  status: limitedUntil ? 'unavailable' : 'ok',
  reason: limitedUntil ? LIMIT : '',
  clientVersions: {},
  checkedAt: NOW,
  unverifiedVersion: false,
  ...(limitedUntil ? { limitedUntil } : {}),
});
const step = (patch: Partial<NeoTodo>) =>
  ({ state: 'doing', blockedBy: null, startedAt: 1, ...patch }) as NeoTodo;
const limitWait = (reviewAt: number) =>
  step({
    state: 'blocked',
    blockedBy: 'waiting',
    wait: { since: 1, reviewAt, driverLimit: 'continue' },
  });

describe('planLimitedTodo', () => {
  test.each([
    [
      'a running todo on a limited driver waits until the reset',
      step({}),
      health(NOW + 60),
      NOW,
      { kind: 'wait', until: NOW + 60, reason: LIMIT },
    ],
    ['a running todo on a healthy driver goes on', step({}), health(), NOW, { kind: 'none' }],
    ['a limit that already passed is no limit', step({}), health(NOW - 1), NOW, { kind: 'none' }],
    ['an unknown driver changes nothing', step({}), undefined, NOW, { kind: 'none' }],
    [
      'a todo blocked on its worker is left to Neo',
      step({ state: 'blocked', blockedBy: 'worker' }),
      health(NOW + 60),
      NOW,
      { kind: 'none' },
    ],
    [
      'a limit wait still in force stays',
      limitWait(NOW + 60),
      health(NOW + 60),
      NOW,
      { kind: 'none' },
    ],
    [
      'a limit moved later moves the wait',
      limitWait(NOW + 60),
      health(NOW + 600),
      NOW,
      { kind: 'wait', until: NOW + 600, reason: LIMIT },
    ],
    [
      'a limit wait resumes once the driver is free',
      limitWait(NOW - 1),
      health(NOW - 1),
      NOW,
      { kind: 'resume' },
    ],
    [
      'a time wait Neo set is not a limit wait',
      step({
        state: 'blocked',
        blockedBy: 'waiting',
        wait: { since: 1, reviewAt: NOW - 1 },
      }),
      health(),
      NOW,
      { kind: 'none' },
    ],
  ] as const)('%s', (_name, todo, driver, now, expected) => {
    expect(planLimitedTodo(todo, driver, now, true)).toEqual(expected);
  });

  test('a running todo whose worker is still mid-turn is left to finish it', () => {
    expect(planLimitedTodo(step({}), health(NOW + 60), NOW, false)).toEqual({ kind: 'none' });
  });
});

const completed = (value: unknown): OperationOutcome =>
  ({ kind: 'completed', value }) as OperationOutcome;

function world(verb: 'start' | 'send' = 'start', daemon?: string) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  db.prepare(
    "INSERT INTO neo_conversation (singleton,id,created_at) VALUES (1,'conversation',0)"
  ).run();
  const store = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  const calls: string[] = [];
  const events: string[] = [];
  const settings = new SettingsRepository(db);
  let limitedUntil: number | undefined;
  const driver = {
    get limitedUntil() {
      return limitedUntil;
    },
    set limitedUntil(until: number | undefined) {
      limitedUntil = until;
      settings.updateGlobalSettings({ driverHealth: { hyperneo: health(until) } });
    },
    unreadable: false,
    refuseSend: false,
    onRefuse: () => {},
    status: undefined as string | undefined,
  };
  const gateway = gatewayFor(db);
  const runner = createNeoTodoRunner({
    limits: () => ({ running: 99, perGroup: 99 }),
    write: gateway.run.bind(gateway),
    store,
    sessions,
    invoke: async (_caller, name, input) => {
      const limited = driver.limitedUntil !== undefined && driver.limitedUntil > Date.now();
      if (name === 'work.adapters' && driver.unreadable)
        return { kind: 'failed', message: 'daemon unreachable' } as OperationOutcome;
      if (name === 'work.adapters')
        return completed({
          ok: true,
          value: [
            {
              id: 'hyperneo',
              capabilities: [],
              health: health(driver.limitedUntil),
            },
          ],
        });
      if (name === 'work.start' || name === 'work.send') {
        calls.push(name);
        if (limited) driver.onRefuse();
        return completed(
          limited || (name === 'work.send' && driver.refuseSend)
            ? {
                ok: false,
                reason: 'usage_limited',
                detail: LIMIT,
                retryAt: driver.limitedUntil ?? Date.now() + 60_000,
              }
            : {
                ok: true,
                value: { ref: { adapter: 'hyperneo', id: 'w-1', ...(daemon ? { daemon } : {}) } },
              }
        );
      }
      if (name === 'work.status' && driver.status)
        return completed({
          ok: true,
          value: {
            ref: input.ref,
            title: 'worker',
            place: { machine: 'laptop', name: 'repo', folder: '/repo' },
            status: driver.status,
            lastActivityAt: Date.now(),
          },
        });
      return completed({
        ok: true,
        value: { status: 'idle', lastActivityAt: Date.now() },
      });
    },
    packs: () => [],
    tell: async () => {},
    attend: async ({ kind }) => {
      events.push(kind);
    },
    changed: () => {},
  });
  store.openMatter({
    id: 'ask',
    projectId: null,
    sessionId: 'neo',
    originMessageId: 'm1',
    title: 'Limits',
    request: 'Limits',
    createdAt: 1,
  });
  const todo = store.addTodo(
    'step',
    'ask',
    {
      approvedAt: 1,
      title: 'step',
      doneWhen: 'done',
      check: null,
      instruction: 'Do it.',
      named: null,
    },
    1
  );
  sessions.create(
    todo.id,
    verb === 'send'
      ? { verb: 'send', ref: { adapter: 'hyperneo', id: 'w-1' } }
      : {
          verb: 'start',
          adapter: 'hyperneo',
          place: {
            machine: 'laptop',
            name: 'repo',
            folder: '/repo',
            ...(daemon ? { daemon } : {}),
          },
        }
  );
  const read = () => store.getTodo(todo.id) as NeoTodo;
  const refresh = () =>
    runner.refresh((_message, error) => {
      throw error;
    });
  const reset = () => {
    driver.limitedUntil = Date.now() - 1;
    store.updateTodo(read(), { wait: { ...read().wait!, reviewAt: Date.now() - 1 } }, Date.now());
  };
  return {
    db,
    runner,
    driver,
    calls,
    events,
    read,
    refresh,
    reset,
    store,
    id: todo.id,
  };
}

let current: ReturnType<typeof world> | null = null;
afterEach(() => {
  current?.db.close();
  current = null;
});

describe('a todo whose worker hits a usage limit', () => {
  test('a worker still in its turn is not parked when the driver is limited', async () => {
    const w = (current = world());
    await w.runner.start(w.id);
    w.driver.status = 'running';
    w.driver.limitedUntil = Date.now() + 3_600_000;
    await w.refresh();
    await w.refresh();
    expect(w.read().state).toBe('doing');
  });

  test('waits for the reset without waking Neo, then the daemon continues its worker', async () => {
    const w = (current = world());
    await w.runner.start(w.id);
    expect(w.read().state).toBe('doing');
    w.driver.status = 'done';
    w.driver.limitedUntil = Date.now() + 3_600_000;

    await w.refresh();
    await w.refresh();
    expect(w.read()).toMatchObject({
      state: 'blocked',
      blockedBy: 'waiting',
      blockedReason: LIMIT,
      wait: { reviewAt: w.driver.limitedUntil, driverLimit: 'continue' },
    });
    expect(w.events).toEqual([]);

    w.reset();
    await w.refresh();
    expect(w.calls).toEqual(['work.start', 'work.send']);
    expect(w.read().blockedBy).not.toBe('waiting');
    expect(w.read().blockedBy).not.toBe('failure');
    expect(w.events).toEqual(['todo.wait_ended']);
  });

  test('a start refused by the limit waits instead of failing, then starts after the reset', async () => {
    const w = (current = world());
    w.driver.limitedUntil = Date.now() + 3_600_000;
    await w.runner.start(w.id);
    expect(w.read()).toMatchObject({
      state: 'blocked',
      blockedBy: 'waiting',
      wait: { reviewAt: w.driver.limitedUntil, driverLimit: 'start' },
    });
    expect(w.events).toEqual([]);

    w.reset();
    await w.refresh();
    expect(w.calls).toEqual(['work.start', 'work.start']);
    expect(w.read().state).toBe('doing');
  });

  test('a fresh start refused by the limit starts again after the reset, not the old worker', async () => {
    const w = (current = world());
    await w.runner.start(w.id);
    w.store.updateTodo(w.read(), { state: 'todo', startedAt: null }, Date.now());
    w.driver.limitedUntil = Date.now() + 3_600_000;
    await w.runner.start(w.id);
    expect(w.read()).toMatchObject({ blockedBy: 'waiting', wait: { driverLimit: 'start' } });

    w.reset();
    await w.refresh();
    expect(w.calls).toEqual(['work.start', 'work.start', 'work.start']);
    expect(w.read().state).toBe('doing');
  });

  test("a limit wait past its reset stays put while a remote worker's health cannot be read", async () => {
    const w = (current = world('start', 'remote'));
    w.driver.limitedUntil = Date.now() + 3_600_000;
    await w.runner.start(w.id);
    w.reset();
    w.driver.unreadable = true;
    await w.refresh();
    expect(w.read()).toMatchObject({ blockedBy: 'waiting', wait: { driverLimit: 'start' } });

    w.driver.unreadable = false;
    await w.refresh();
    expect(w.calls).toEqual(['work.start', 'work.start']);
    expect(w.read().state).toBe('doing');
  });

  test('a refused start whose limit wait cannot be recorded is not left claimed', async () => {
    const w = (current = world());
    w.driver.limitedUntil = Date.now() + 3_600_000;
    w.driver.onRefuse = () => {
      w.store.askQuestion(
        'decision',
        'ask',
        {
          kind: 'reply',
          text: 'Answer first',
          todoId: w.id,
          options: null,
          multiple: false,
          yesLabel: null,
          noLabel: null,
        },
        Date.now()
      );
    };
    await w.runner.start(w.id);
    expect(w.read()).toMatchObject({ state: 'blocked', blockedBy: 'waiting' });
    expect(w.read().wait).toEqual({ since: expect.any(Number) });
  });

  test('a limit reset leaves a started step waiting for its open card', async () => {
    const w = (current = world());
    await w.runner.start(w.id);
    w.driver.status = 'done';
    w.driver.limitedUntil = Date.now() + 3_600_000;
    await w.refresh();
    await w.refresh();
    expect(w.read().wait?.driverLimit).toBe('continue');
    const card = w.store.askQuestion(
      'decision',
      'ask',
      {
        kind: 'reply',
        text: 'Which route should the worker take?',
        todoId: w.id,
        options: null,
        multiple: false,
        yesLabel: null,
        noLabel: null,
      },
      Date.now()
    );
    w.reset();
    await w.refresh();
    expect(w.store.getQuestion(card.id)?.state).toBe('open');
    expect(w.read()).toMatchObject({ state: 'blocked', blockedBy: 'waiting' });
    expect(w.read().wait).toEqual({ since: expect.any(Number) });
    expect(w.calls).toEqual(['work.start']);
  });

  test('a worker waiting on the human at the reset is left for the human, not failed', async () => {
    const w = (current = world());
    await w.runner.start(w.id);
    w.driver.status = 'done';
    w.driver.limitedUntil = Date.now() + 3_600_000;
    await w.refresh();
    await w.refresh();
    expect(w.read().blockedBy).toBe('waiting');
    w.reset();
    w.driver.status = 'needs_you';
    await w.refresh();
    expect(w.read().blockedBy).not.toBe('failure');
    expect(w.read().blockedBy).not.toBe('waiting');
    expect(w.events).toContain('todo.wait_ended');
  });

  test("a remote worker's continue the limit refuses again at the reset waits again", async () => {
    const w = (current = world('start', 'remote'));
    await w.runner.start(w.id);
    w.driver.status = 'done';
    w.driver.limitedUntil = Date.now() + 3_600_000;
    await w.refresh();
    await w.refresh();
    expect(w.read().blockedBy).toBe('waiting');
    w.reset();
    w.driver.refuseSend = true;
    await w.refresh();
    expect(w.read()).toMatchObject({ blockedBy: 'waiting', wait: { driverLimit: 'continue' } });
    expect(w.events).toEqual([]);
  });

  test('a send to its session refused by the limit waits, then sends again after the reset', async () => {
    const w = (current = world('send'));
    w.driver.limitedUntil = Date.now() + 3_600_000;
    await w.runner.start(w.id);
    expect(w.read()).toMatchObject({ blockedBy: 'waiting', wait: { driverLimit: 'start' } });

    w.reset();
    await w.refresh();
    expect(w.calls).toEqual(['work.send', 'work.send']);
    expect(w.read().state).toBe('doing');
    expect(w.events).toEqual(['todo.wait_ended']);
  });
});
