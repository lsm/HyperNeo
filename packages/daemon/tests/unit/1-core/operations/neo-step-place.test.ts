import { describe, expect, test } from 'bun:test';
import type { NeoStepFacts } from '../../../../src/lib/neo/attention/owner.ts';
import {
  type NeoStepPlace,
  type NeoStepPlaceFacts,
  neoStepPlace,
} from '../../../../src/lib/neo/human-queue.ts';

const facts = (change: Partial<NeoStepPlaceFacts> = {}): NeoStepPlaceFacts => ({
  todo: {
    state: 'todo',
    blockedBy: null,
    createdAt: 10,
    approvedAt: 20,
    startedAt: null,
    finishedAt: null,
  },
  covered: false,
  parked: false,
  held: false,
  prerequisites: [],
  answerPending: false,
  cardClosedAt: null,
  failedAt: null,
  worker: null,
  packWaiting: false,
  start: null,
  now: 0,
  ...change,
});
const doing = { ...facts().todo, state: 'doing' as const, startedAt: 30 };
const blocked = (blockedBy: NeoStepFacts['todo']['blockedBy']) => ({
  ...doing,
  state: 'blocked' as const,
  blockedBy,
});
const waiting = (wait: NonNullable<NeoStepFacts['todo']['wait']>) => ({
  ...blocked('waiting'),
  wait,
});
const until = { pack: 'coding', kind: 'pr_merged', params: {} };
const idle = { status: 'idle' as const, since: 50 };
const DAY = 24 * 3_600_000;
const checked = { ...facts().todo, instruction: null, check: until };

describe('neoStepPlace', () => {
  test.each<[string, NeoStepPlaceFacts, NeoStepPlace]>([
    [
      'an open card names the step',
      facts({ covered: true, todo: blocked('failure') }),
      { state: 'human', mover: 'human' },
    ],
    [
      'every open card naming the step is parked',
      facts({ covered: true, parked: true, todo: blocked('failure') }),
      { state: 'set_aside', mover: 'human' },
    ],
    [
      'the human held the step',
      facts({ held: true, todo: blocked('held') }),
      { state: 'set_aside', mover: 'human' },
    ],
    [
      'a wait whose condition failed',
      facts({ todo: waiting({ since: 1, until, failed: { at: 40, url: 'u', reason: 'r' } }) }),
      { state: 'working', mover: 'neo', reason: 'wait_failed', since: 40 },
    ],
    [
      'a condition wait past its review time',
      facts({ todo: waiting({ since: 1, until, reviewAt: 100 }), now: 100 }),
      { state: 'working', mover: 'neo', reason: 'wait_review', since: 100 },
    ],
    [
      'a time-only wait that is due',
      facts({ todo: waiting({ since: 1, reviewAt: 100 }), now: 100 }),
      { state: 'working', mover: 'daemon' },
    ],
    [
      'a condition wait before its review time',
      facts({ todo: waiting({ since: 1, until, reviewAt: 100 }), now: 99 }),
      { state: 'waiting', mover: 'condition' },
    ],
    [
      'a time-only wait before its time',
      facts({ todo: waiting({ since: 1, reviewAt: 100 }), now: 99 }),
      { state: 'waiting', mover: 'time' },
    ],
    [
      'a failed step',
      facts({ todo: blocked('failure'), worker: idle }),
      { state: 'working', mover: 'neo', reason: 'failed', since: 50 },
    ],
    [
      'a removed earlier step',
      facts({ prerequisites: [{ state: 'removed', finishedAt: 60 }] }),
      { state: 'working', mover: 'neo', reason: 'prerequisite_gone', since: 60 },
    ],
    [
      'an unfinished earlier step',
      facts({ prerequisites: [{ state: 'doing', finishedAt: null }] }),
      { state: 'waiting', mover: 'prerequisite' },
    ],
    [
      'an answer still being delivered',
      facts({ todo: blocked('needs-human'), answerPending: true, worker: idle }),
      { state: 'working', mover: 'daemon' },
    ],
    [
      'a question with no card',
      facts({ todo: blocked('question'), cardClosedAt: 70, worker: idle }),
      { state: 'working', mover: 'neo', reason: 'unanswered', since: 70 },
    ],
    [
      'a worker whose state is unknown',
      facts({ todo: doing, worker: { status: 'unknown', since: 50 } }),
      { state: 'working', mover: 'daemon' },
    ],
    [
      'a running worker',
      facts({ todo: doing, worker: { status: 'running', since: 50 } }),
      { state: 'working', mover: 'worker' },
    ],
    [
      'a queued worker',
      facts({ todo: doing, worker: { status: 'queued', since: 50 } }),
      { state: 'working', mover: 'worker' },
    ],
    [
      'the pack says the check is not met yet',
      facts({ todo: doing, worker: idle, packWaiting: true }),
      { state: 'waiting', mover: 'pack' },
    ],
    [
      'an idle worker with nothing to wait on',
      facts({ todo: doing, worker: idle }),
      { state: 'working', mover: 'neo', reason: 'idle_worker', since: 50 },
    ],
    [
      'a step the daemon can start',
      facts({ start: 'ready' }),
      { state: 'working', mover: 'daemon' },
    ],
    [
      'a check with no instruction before its deadline',
      facts({ todo: checked, now: 10 + DAY - 1 }),
      { state: 'working', mover: 'daemon' },
    ],
    [
      'a check with no instruction past its deadline',
      facts({ todo: checked, now: 10 + DAY }),
      { state: 'working', mover: 'neo', reason: 'check_overdue', since: 10 + DAY },
    ],
    [
      'a step with no target',
      facts(),
      { state: 'working', mover: 'neo', reason: 'no_worker', since: 20 },
    ],
  ])('%s', (_name, input, place) => {
    expect(neoStepPlace(input)).toEqual(place);
  });

  test('an open card or a hold shows over every later mover', () => {
    const later = {
      todo: waiting({ since: 1, until }),
      prerequisites: [{ state: 'doing' as const, finishedAt: null }],
      worker: { status: 'running' as const, since: 50 },
      packWaiting: true,
    };
    expect([
      neoStepPlace(facts({ ...later, covered: true })),
      neoStepPlace(facts({ ...later, covered: true, parked: true })),
      neoStepPlace(facts({ ...later, held: true })),
    ]).toEqual([
      { state: 'human', mover: 'human' },
      { state: 'set_aside', mover: 'human' },
      { state: 'set_aside', mover: 'human' },
    ]);
  });

  test('a card and a hold show one state as each ends', () => {
    const steps = [
      facts({ covered: true, held: true, todo: blocked('held') }),
      facts({ covered: true, parked: true, held: true, todo: blocked('held') }),
      facts({ held: true, todo: blocked('held') }),
      facts({ todo: doing, worker: { status: 'running', since: 50 } }),
    ];
    expect(steps.map((step) => neoStepPlace(step))).toEqual([
      { state: 'human', mover: 'human' },
      { state: 'set_aside', mover: 'human' },
      { state: 'set_aside', mover: 'human' },
      { state: 'working', mover: 'worker' },
    ]);
  });
});
