import { describe, expect, test } from 'bun:test';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import {
  type NeoWorkSweep,
  planAskSettles,
  planLinkHolds,
  sweepNeoWork,
  watchNeoAsks,
} from '../../../../src/lib/neo/work-sweep.ts';

const card = (id: string, until: number, daemon = 'desk') => ({
  ref: { adapter: 'claude-desktop', id, daemon },
  publication: null,
  until,
});

describe('planLinkHolds', () => {
  const attached = (daemon: string) => daemon === 'desk';

  test('holds each linked Desktop session on an attached daemon until its latest link ends', () => {
    expect(
      planLinkHolds([card('a', 5), card('a', 9), card('a', 7), card('b', 3)], attached)
    ).toEqual([
      { daemon: 'desk', id: 'a', until: 9 },
      { daemon: 'desk', id: 'b', until: 3 },
    ]);
  });

  test.each([
    ['a daemon that is not attached', card('a', 5, 'gone')],
    ['a local session', { ...card('a', 5), ref: { adapter: 'claude-desktop', id: 'a' } }],
    [
      'another kind of worker',
      { ...card('a', 5), ref: { adapter: 'codex', id: 'a', daemon: 'desk' } },
    ],
  ])('skips %s', (_name, link) => {
    expect(planLinkHolds([link], attached)).toEqual([]);
  });
});

const todo = (id: string, facts: Partial<NeoTodo> = {}) =>
  ({ id, askId: 'ask', state: 'done', updatedAt: 4, dependsOn: [], ...facts }) as NeoTodo;

describe('planAskSettles', () => {
  test('settles an ask at the version of its todos and leaves one with a plan gap', () => {
    const investigated = todo('t2', { askId: 'open', named: { workKind: 'investigate' } } as never);
    const asks = [
      { id: 'ask', family: [todo('t1')] },
      { id: 'open', family: [investigated] },
    ];
    expect(planAskSettles(asks, new Set())).toEqual({ ask: 't1:done:4' });
  });
});

describe('sweepNeoWork', () => {
  const sweep = (steps: string[], over: Partial<NeoWorkSweep> = {}): NeoWorkSweep => {
    const note = (name: string) => async () => void steps.push(name);
    return {
      isAttached: () => true,
      readAttachedLinks: async () => [card('a', 5)],
      renewLinkHolds: async (holds) => void steps.push(`hold ${holds.map(({ id }) => id)}`),
      deliverAnswers: note('answers'),
      refreshTodos: note('todos'),
      closeDesktopWork: () => void steps.push('desktop'),
      watchAsks: note('asks'),
      ...over,
    };
  };

  test('runs every check once, in order', async () => {
    const steps: string[] = [];
    await sweepNeoWork(sweep(steps));
    expect(steps).toEqual(['hold a', 'answers', 'todos', 'desktop', 'asks']);
  });

  test('stops and fails when the todo refresh fails', async () => {
    const steps: string[] = [];
    const refreshTodos = async () => {
      throw new Error('todos unreadable');
    };
    await expect(sweepNeoWork(sweep(steps, { refreshTodos }))).rejects.toThrow('todos unreadable');
    expect(steps).toEqual(['hold a', 'answers']);
  });
});

describe('watchNeoAsks', () => {
  test('settles the planned asks, then wakes stalled asks, then watches sessions', async () => {
    const steps: unknown[] = [];
    await watchNeoAsks({
      readTurnedAsks: async () => [{ id: 'ask', family: [todo('t1')] }],
      implementationKinds: () => new Set(),
      settleAsks: async (versions) => void steps.push(versions),
      wakeStalledAsks: async () => void steps.push('wake'),
      watchSessions: async () => void steps.push('sessions'),
    });
    expect(steps).toEqual([{ ask: 't1:done:4' }, 'wake', 'sessions']);
  });
});
