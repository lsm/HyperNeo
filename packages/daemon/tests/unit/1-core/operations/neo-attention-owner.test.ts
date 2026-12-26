import { describe, expect, test } from 'bun:test';
import { type NeoStepFacts, nextStepOwner } from '../../../../src/lib/neo/attention/owner.ts';

const facts = (change: Partial<NeoStepFacts> = {}): NeoStepFacts => ({
  todo: {
    state: 'todo',
    blockedBy: null,
    createdAt: 10,
    approvedAt: 20,
    startedAt: null,
    finishedAt: null,
    instruction: 'Do the step.',
  },
  target: true,
  covered: false,
  held: false,
  prerequisites: [],
  answerPending: false,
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
const idle = { status: 'idle' as const, since: 50 };
const checked = {
  ...facts().todo,
  instruction: null,
  check: { pack: 'coding', kind: 'pr_merged', params: {} },
};

describe('nextStepOwner', () => {
  test('a probe belongs to the daemon until the review deadline', () => {
    const todo = {
      ...blocked('waiting'),
      wait: { since: 100, reviewAt: 200, probe: { every: 10, ask: 'Check the queue.' } },
    };
    expect(nextStepOwner(facts({ todo, now: 199 }))).toEqual({ owner: 'daemon' });
    expect(nextStepOwner(facts({ todo, now: 200 }))).toEqual({
      owner: 'neo',
      reason: 'wait_review',
      since: 200,
    });
  });

  test.each<[string, NeoStepFacts, ReturnType<typeof nextStepOwner>]>([
    [
      'an open card covers the todo',
      facts({ covered: true, todo: blocked('failure') }),
      { owner: 'human' },
    ],
    [
      'Neo put the todo on hold',
      facts({ held: true, todo: blocked('failure') }),
      { owner: 'nobody' },
    ],
    [
      'a failed todo with an idle worker',
      facts({ todo: blocked('failure'), worker: idle }),
      { owner: 'neo', reason: 'failed', since: 50 },
    ],
    [
      'a failure long after its worker went idle',
      facts({
        todo: blocked('failure'),
        failedAt: 72 * 3_600_000,
        worker: { status: 'idle', since: 0 },
      }),
      { owner: 'neo', reason: 'failed', since: 72 * 3_600_000 },
    ],
    [
      'a prerequisite that failed later',
      facts({
        prerequisites: [{ state: 'blocked', blockedBy: 'failure', finishedAt: null, failedAt: 90 }],
      }),
      { owner: 'neo', reason: 'prerequisite_gone', since: 90 },
    ],
    [
      'a removed prerequisite',
      facts({ prerequisites: [{ state: 'removed', finishedAt: 60 }], start: 'ready' }),
      { owner: 'neo', reason: 'prerequisite_gone', since: 60 },
    ],
    [
      'a failed prerequisite',
      facts({ prerequisites: [{ state: 'blocked', blockedBy: 'failure', finishedAt: null }] }),
      { owner: 'neo', reason: 'prerequisite_gone', since: 20 },
    ],
    [
      'an unfinished prerequisite',
      facts({ prerequisites: [{ state: 'doing', finishedAt: null }] }),
      { owner: 'prerequisite' },
    ],
    [
      'an answer still being delivered',
      facts({ todo: doing, answerPending: true, worker: idle }),
      { owner: 'daemon' },
    ],
    [
      'an idle worker with no pending answer, even with a start target',
      facts({ todo: doing, start: 'ready', worker: idle }),
      { owner: 'neo', reason: 'idle_worker', since: 50 },
    ],
    [
      'unknown live status',
      facts({ todo: doing, worker: { status: 'unknown', since: 50 } }),
      { owner: 'daemon' },
    ],
    [
      'a running worker',
      facts({ todo: doing, worker: { status: 'running', since: 50 } }),
      { owner: 'worker' },
    ],
    [
      'an idle worker with an open pull request',
      facts({ todo: doing, worker: idle, packWaiting: true }),
      { owner: 'pack' },
    ],
    ['a target with a queue hold', facts({ start: 'held' }), { owner: 'daemon' }],
    [
      'a claimed step whose worker is not recorded yet',
      facts({ todo: doing }),
      { owner: 'daemon' },
    ],
    ['a target the queue would start now', facts({ start: 'ready' }), { owner: 'daemon' }],
    [
      'no start target after its prerequisite finished',
      facts({ prerequisites: [{ state: 'done', finishedAt: 80 }] }),
      { owner: 'neo', reason: 'no_worker', since: 80 },
    ],
    [
      'a check-only step is Neo’s turn at once, even when its pack check is not met',
      facts({ todo: checked, packWaiting: true }),
      { owner: 'neo', reason: 'work_missing', since: 20 },
    ],
    [
      'an instruction and no target is Neo’s own step, even when its pack check is not met',
      facts({
        target: false,
        packWaiting: true,
        prerequisites: [{ state: 'done', finishedAt: 80 }],
      }),
      { owner: 'neo', reason: 'no_worker', since: 80 },
    ],
    [
      'an implementation plan with no target reports its missing steps',
      facts({ target: false, planAttention: 'plan_steps_missing' }),
      { owner: 'neo', reason: 'plan_steps_missing', since: 20 },
    ],
    [
      'a plan with no target still waits on its pack',
      facts({ target: false, planAttention: 'plan_steps_missing', packWaiting: true }),
      { owner: 'pack' },
    ],
    [
      'a plan ready to start stays with the daemon',
      facts({ start: 'ready', planAttention: 'plan_steps_missing' }),
      { owner: 'daemon' },
    ],
    [
      'the current sign-off card owns the plan while it is open',
      facts({ target: false, planAttention: 'signoff_open' }),
      { owner: 'human' },
    ],
    [
      'a bind with no instruction is Working while its session runs',
      facts({ todo: { ...doing, instruction: null }, worker: { status: 'running', since: 50 } }),
      { owner: 'worker' },
    ],
    [
      'a bind with no instruction is Neo’s turn once its session is idle, even with a pack wait',
      facts({ todo: { ...doing, instruction: null }, worker: idle, packWaiting: true }),
      { owner: 'neo', reason: 'work_missing', since: 50 },
    ],
    [
      'a step with no instruction still waits on its unfinished prerequisite',
      facts({ todo: checked, prerequisites: [{ state: 'doing', finishedAt: null }] }),
      { owner: 'prerequisite' },
    ],
    [
      'a step with no instruction that the human set aside stays set aside',
      facts({ todo: checked, held: true }),
      { owner: 'nobody' },
    ],
    ...(['environment', 'stalled', 'worker', 'check'] as const).flatMap(
      (blocker): [string, NeoStepFacts, ReturnType<typeof nextStepOwner>][] => [
        [
          `blocked by ${blocker} with an idle worker is Neo’s turn, even with a pack wait`,
          facts({ todo: blocked(blocker), worker: idle, packWaiting: true }),
          { owner: 'neo', reason: blocker, since: 50 },
        ],
        [
          `blocked by ${blocker} with no worker is Neo’s turn`,
          facts({ todo: blocked(blocker), start: 'ready' }),
          { owner: 'neo', reason: blocker, since: 30 },
        ],
        [
          `blocked by ${blocker} with a running worker is Working with that worker`,
          facts({ todo: blocked(blocker), worker: { status: 'running', since: 50 } }),
          { owner: 'worker' },
        ],
      ]
    ),
    [
      'a check with an instruction and no start target is still Neo’s to start',
      facts({ todo: { ...checked, instruction: 'Merge it.' }, target: false }),
      { owner: 'neo', reason: 'no_worker', since: 20 },
    ],
    [
      'an idle worker with nothing to wait on',
      facts({ todo: doing, worker: idle, start: 'ready' }),
      { owner: 'neo', reason: 'idle_worker', since: 50 },
    ],
  ])('%s', (_name, input, owner) => {
    expect(nextStepOwner(input)).toEqual(owner);
  });

  test('a second failure with the worker unchanged is a new incident', () => {
    const first = nextStepOwner(facts({ todo: blocked('failure'), failedAt: 100, worker: idle }));
    const second = nextStepOwner(facts({ todo: blocked('failure'), failedAt: 200, worker: idle }));
    expect([first, second]).toEqual([
      { owner: 'neo', reason: 'failed', since: 100 },
      { owner: 'neo', reason: 'failed', since: 200 },
    ]);
  });

  test('a later daemon write to the todo does not move since', () => {
    const before = nextStepOwner(facts({ todo: blocked('failure'), worker: idle }));
    const after = nextStepOwner(
      facts({ todo: { ...blocked('failure'), updatedAt: 9_999 } as never, worker: idle })
    );
    expect(after).toEqual(before);
  });
});
