import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Session } from '@hyperneo/shared';
import {
  createNeoGoalRounds,
  renderNeoGoalSteps,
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

const step = (id: string, finishedAt: number, report: string | null) => ({
  id,
  title: `Step ${id}`,
  state: 'done' as const,
  report,
  evidence: null,
  finishedAt,
});

describe('renderNeoGoalSteps', () => {
  test('lists finished steps oldest first with their results', () => {
    const text = renderNeoGoalSteps([
      step('b', 2, 'Coverage 62%'),
      step('a', 1, 'Coverage 60%'),
      { ...step('c', 3, null), evidence: 'PR merged' },
      step('d', 4, null),
      { ...step('open', 5, 'Halfway'), state: 'doing' },
      { ...step('e', 6, 'Halfway'), evidence: 'Neo saw it live' },
    ]);
    expect(text.split('\n')).toEqual([
      '- Step a (a): Coverage 60%',
      '- Step b (b): Coverage 62%',
      '- Step c (c): Closed on: PR merged',
      '- Step d (d): no result was saved; read the todo and its worker.',
      '- Step e (e): Halfway',
      '  Closed on: Neo saw it live',
    ]);
    expect(renderNeoGoalSteps([])).toBe('None yet.');
  });

  test('keeps the newest steps when there are too many', () => {
    const many = Array.from({ length: 20 }, (_, at) => step(`s${at}`, at, 'x'.repeat(2000)));
    const text = renderNeoGoalSteps(many);
    expect(text).toMatch(/^13 earlier steps are not shown/);
    expect(text).toContain('Step s19');
    expect(text).not.toContain('Step s12 ');
    expect(text.length).toBeLessThan(12_200);
  });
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
    steps: async (matterId: string) => [step(`${matterId}-1`, 1, `Result of ${matterId}`)],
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
    expect(sent[0].text).toContain('- Step a-1 (a-1): Result of a');
    expect(sent[0].text).not.toContain('Grow b');
    expect(sent[0].text).not.toContain('Result of b');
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
