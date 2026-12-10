import { workerIdentity } from '@hyperneo/shared/types/worker-identity';
import { describe, expect, test } from 'vitest';
import { decideNeoTodoNudge, needsTranscriptInput } from '../../../../src/lib/neo/nudge.ts';

const minute = 60_000;
const ref = { adapter: 'hyperneo', id: 'worker' };
const context = {
  todo: { id: 'todo', state: 'doing', instruction: 'Continue', startedAt: 0, createdAt: 0 },
  ask: { status: 'open', originMessageId: null },
  ref,
  verb: 'start',
  prior: null,
  cards: [],
  lastDeliveryAt: null,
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

describe('a triaged blocker report', () => {
  const report = { id: 'report', dispatchId: 'first', at: 10 * minute };
  const reported = {
    ...context,
    prior: { since: 0, nudges: 0, blockerReport: { ...report, triagedAt: 10 * minute } },
  } as const;
  const resumed = 50 * minute;

  test.each([
    ['no later work', null, null, 0, 200, null],
    ['a delivery before the report', 5 * minute, null, 0, 200, null],
    ['a delivery at the report time', 10 * minute, null, 0, 200, null],
    ['a later delivery, not yet idle long', resumed, null, 0, 69, null],
    ['a later delivery, then quiet', resumed, null, 0, 70, 'remind'],
    ['an input before the report', null, 5 * minute, 0, 200, null],
    ['a later transcript input, not yet idle long', null, resumed, 0, 69, null],
    ['a later transcript input, then quiet', null, resumed, 0, 70, 'remind'],
    ['later driver activity, then quiet', null, null, resumed, 70, 'remind'],
  ] as const)('with %s', (_label, lastDeliveryAt, lastInputAt, lastActivityAt, minutes, action) => {
    const decision = decideNeoTodoNudge(
      { ...reported, lastDeliveryAt },
      { ...stopped, lastActivityAt, lastInputAt },
      minutes * minute,
      true
    );
    expect(decision?.plan?.kind ?? null).toBe(action);
  });

  test.each([
    ['only a transcript can clear it', reported, stopped, true],
    ['a delivery already cleared it', { ...reported, lastDeliveryAt: resumed }, stopped, false],
    ['the status read already had its inputs', reported, { ...stopped, lastInputAt: null }, false],
    ['the worker is queued', reported, { ...stopped, status: 'queued' }, false],
    ['there is no report', context, stopped, false],
  ] as const)('decides whether to read the transcript when %s', (_label, facts, live, expected) => {
    expect(needsTranscriptInput(facts, live)).toBe(expected);
  });
});
