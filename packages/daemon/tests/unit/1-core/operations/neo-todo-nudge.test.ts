import { workerIdentity } from '@hyperneo/shared/types/worker-identity';
import { describe, expect, test } from 'vitest';
import { decideNeoTodoNudge } from '../../../../src/lib/neo/nudge.ts';

const minute = 60_000;
const ref = { adapter: 'hyperneo', id: 'worker' };
const context = {
  todo: { id: 'todo', state: 'doing', instruction: 'Continue', startedAt: 0, createdAt: 0 },
  ask: { status: 'open', originMessageId: null },
  ref,
  verb: 'start',
  prior: null,
  cards: [],
} as const;
const stopped = { status: 'stopped', lastActivityAt: 0 } as const;

describe('decideNeoTodoNudge', () => {
  test.each([
    ['first reminder', context, stopped, 20, true, 'remind', 1],
    [
      'second reminder',
      { ...context, prior: { since: 0, nudges: 1 } },
      stopped,
      40,
      true,
      'remind',
      2,
    ],
    ['redispatch', context, stopped, 60, true, 'redispatch', 0],
    ['wait for capacity', context, stopped, 60, false, null, 0],
    ['stall an adopted worker', { ...context, verb: 'send' }, stopped, 60, true, 'stall', 3],
    [
      'stall after redispatch',
      { ...context, prior: { since: 0, nudges: 0, redispatched: true } },
      stopped,
      60,
      true,
      'stall',
      3,
    ],
    [
      'quiet tracker',
      { ...context, ask: { ...context.ask, originMessageId: 'neo-track:1' } },
      stopped,
      40,
      true,
      null,
      0,
    ],
    [
      'focused worker',
      {
        ...context,
        ask: {
          ...context.ask,
          focusedSession: { ...workerIdentity(ref, null), provider: 'hyperneo', link: null },
        },
      },
      stopped,
      60,
      true,
      null,
      null,
    ],
    ['queued worker', context, { ...stopped, status: 'queued' }, 60, true, null, null],
  ] as const)('%s', (_label, facts, live, minutes, move, action, nudges) => {
    const decision = decideNeoTodoNudge(facts, live, minutes * minute, move);
    expect(decision?.plan?.kind ?? null).toBe(action);
    expect(decision?.next.nudges ?? null).toBe(nudges);
  });
});
