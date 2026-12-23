import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Session } from '@hyperneo/shared';
import {
  createNeoGoalRounds,
  type NeoGoalPlan,
} from '../../../../src/lib/neo/attention/goal-round.ts';
import { NEO_CHILD_LIMIT } from '../../../../src/lib/neo/child-session.ts';
import type { CreateSessionParams } from '../../../../src/lib/session/session-lifecycle.ts';

const neo = {
  id: 'neo:main',
  workspacePath: '/neo',
  config: { model: 'claude-opus-5-5', systemPrompt: 'You are Neo' },
} as unknown as Session;

const item = (id: string): NeoGoalPlan => ({
  goal: { id, title: `Grow ${id}`, doneWhen: '100 users' },
  plan: {
    message: { uuid: `round-${id}`, text: '- all todos are finished', workerReports: [] },
    consume: [],
    told: [],
  } as unknown as NeoGoalPlan['plan'],
});

describe('createNeoGoalRounds', () => {
  let created: CreateSessionParams[];
  let archived: string[];
  let sent: { sessionId: string; text?: string }[];
  let released: number;
  let leftovers: Session[];
  let failures: unknown[];
  const deps = {
    neo: () => neo,
    create: async (params: CreateSessionParams) => {
      created.push(params);
      return params.sessionId!;
    },
    close: async () => {},
    archive: async (id: string) => {
      archived.push(id);
    },
    sessions: () => leftovers,
    failed: (error: unknown) => {
      failures.push(error);
    },
    released: () => {
      released += 1;
    },
  };
  const commit = async (sessionId: string, plan: NeoGoalPlan['plan']) => {
    sent.push({ sessionId, text: plan.message?.text });
    return true;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    created = [];
    archived = [];
    sent = [];
    released = 0;
    leftovers = [];
    failures = [];
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('several goals run at once, each in a fresh copy of Neo briefed on that goal only', async () => {
    const goals = createNeoGoalRounds(deps);
    await Promise.all([goals.start(item('a'), commit), goals.start(item('b'), commit)]);
    expect(created).toHaveLength(2);
    expect(new Set(created.map(({ sessionId }) => sessionId)).size).toBe(2);
    expect(created[0]).toMatchObject({
      sessionId: expect.stringMatching(/^neo:goal:/),
      parentSessionId: neo.id,
      config: neo.config,
    });
    expect(sent[0].text).toMatch(
      /matter a, "Grow a"[\s\S]*100 users[\s\S]*memory\.search[\s\S]*all todos are finished/
    );
    expect(sent[0].text).not.toContain('Grow b');
    expect([goals.running('a'), goals.running('b'), goals.running('c')]).toEqual([
      true,
      true,
      false,
    ]);
  });

  test('a round closes when its turn ends, and only after it worked', async () => {
    const goals = createNeoGoalRounds(deps);
    await goals.start(item('a'), commit);
    const id = created[0].sessionId!;
    goals.observe(id, 'idle');
    expect(goals.running('a')).toBe(true);
    goals.observe(id, 'processing');
    goals.observe(id, 'idle');
    await vi.advanceTimersByTimeAsync(0);
    expect(goals.running('a')).toBe(false);
    expect({ archived, released }).toEqual({ archived: [id], released: 1 });
  });

  test('a stuck round is closed at the time limit', async () => {
    const goals = createNeoGoalRounds(deps);
    await goals.start(item('a'), commit);
    await vi.advanceTimersByTimeAsync(NEO_CHILD_LIMIT);
    expect(goals.running('a')).toBe(false);
  });

  test('a brief that cannot be sent frees the goal without starting another at once', async () => {
    const goals = createNeoGoalRounds(deps);
    await goals.start(item('a'), async () => false);
    await goals.start(item('a'), async () => {
      throw new Error('database closed');
    });
    expect(goals.running('a')).toBe(false);
    expect({ released, closed: archived.length }).toEqual({ released: 0, closed: 2 });
    expect(failures).toEqual([new Error('database closed')]);
  });

  test('a restart closes only the goal rounds left open', async () => {
    leftovers = [
      { id: 'neo:goal:left', status: 'active' },
      { id: 'neo:goal:old', status: 'archived' },
      { id: 'neo:main', status: 'active' },
    ] as Session[];
    await createNeoGoalRounds(deps).recover();
    expect(archived).toEqual(['neo:goal:left']);
  });
});
