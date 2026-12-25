import { describe, expect, test } from 'vitest';
import type { NeoPack } from '../../../../src/lib/neo/pack-contract.ts';
import { admitNeoTodoWait, readNeoTodoWait } from '../../../../src/lib/neo/todo-operations.ts';
import { parseNeoWorkerBlocker } from '../../../../src/lib/neo/worker-blocker.ts';

const now = 1000;
const todoId = 'todo';
const url = 'https://github.com/example/work/pull/1';
const until = { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } };
const packs: NeoPack[] = [
  {
    id: 'coding',
    describe: 'Coding',
    instructions: () => null,
    todos: {
      schema: () => {},
      check: async () => null,
      wait: {
        accepts: ({ kind, params }, id) =>
          kind === until.kind && String(params.urls) === url && id === todoId,
        fromWorkerReport: (reason) => (reason === url ? until : null),
        read: async () => null,
      },
    },
  },
];

describe('admitNeoTodoWait', () => {
  test.each([
    ['a pack condition', { reason: url, until }, { wait: url, until }],
    ['a review time', { reason: 'Later', reviewAt: now + 1 }, { wait: 'Later', reviewAt: now + 1 }],
    ['releasing a wait', { reason: null }, { wait: null }],
  ])('admits %s', (_name, input, value) => {
    expect(admitNeoTodoWait({ todoId, prompt: null, ...input }, now)).toEqual({
      value: { todoId, ...value },
    });
  });

  test.each([
    ['a release with an end', { reason: null, until }, 'invalid_wait'],
    ['no end', { reason: 'Later' }, 'wait_needs_end'],
    ['an unsupported condition', { reason: url, until: null }, 'unsupported_until'],
    ['a past review time', { reason: 'Later', reviewAt: now - 1 }, 'invalid_review_at'],
    ['the current time', { reason: 'Now', reviewAt: now }, 'invalid_review_at'],
    [
      'a distant review time',
      { reason: 'Later', reviewAt: now + 31 * 86_400_000 },
      'invalid_review_at',
    ],
  ])('rejects %s', (_name, input, reason) => {
    expect(admitNeoTodoWait({ todoId, prompt: null, ...input }, now)).toEqual({
      reason: { ok: false, reason: expect.stringContaining(`${reason}:`) },
    });
  });
});

describe('readNeoTodoWait', () => {
  test.each([
    ['an invalid condition', todoId, { ...until, extra: true }],
    ['an unknown pack', todoId, { ...until, pack: 'unknown' }],
    ['a refused condition', todoId, { ...until, params: {} }],
    ['a refused todo', 'other', until],
  ])('records %s as unsupported', (_name, id, condition) => {
    expect(
      readNeoTodoWait({ todoId: id, reason: url, until: condition }, packs, null).until
    ).toBeNull();
  });
});

describe('parseNeoWorkerBlocker', () => {
  test.each([
    [`Work paused.\nBlocked (waiting): ${url}\r\n`, { kind: 'waiting', reason: url, until }],
    ['Blocked (waiting): the other step', null],
    [
      'Done for now.\nBlocked (waiting): 30 min: check the queue',
      { kind: 'waiting', reason: 'check the queue', minutes: 30 },
    ],
    [
      `Blocked (waiting): 5 min: check ${url}`,
      { kind: 'waiting', reason: `check ${url}`, minutes: 5 },
    ],
    ['Blocked (waiting): 30 min', null],
    [`Blocked (waiting): ${url}\nMore text`, null],
    [`> Blocked (waiting): ${url}`, null],
    ['Blocked (environment): Network failed', { kind: 'environment', reason: 'Network failed' }],
    ['Blocked (needs_human): Approval', { kind: 'needs-human', reason: 'Approval' }],
  ])('parses the final line in %j', (message, expected) => {
    expect(parseNeoWorkerBlocker(message, packs)).toEqual(expected);
  });

  test('ignores waits when no pack recognizes them', () => {
    expect(parseNeoWorkerBlocker(`Blocked (waiting): ${url}`)).toBeNull();
  });
});
