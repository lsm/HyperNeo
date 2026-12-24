import { describe, expect, test } from 'bun:test';
import { planNeoRemainingRecord } from '../../../../src/lib/neo/todo-remaining.ts';

const doer = { adapter: 'hyperneo', id: 'worker' };
const sender = { session: 'worker', ref: doer };
const asked = { at: 1, key: 'k', input: null, doer: 'worker' };

describe('planNeoRemainingRecord', () => {
  test.each([
    [
      'the doer',
      { remaining: null, doer },
      sender,
      { at: 5, session: 'worker', items: ['x'], text: 'Did it' },
    ],
    [
      'the doer after a question',
      { remaining: { asked }, doer },
      sender,
      { at: 5, session: 'worker', items: ['x'], text: 'Did it' },
    ],
    ['a todo with no doer', { remaining: null, doer: null }, sender, null],
    ['a legacy todo', { remaining: { legacy: true as const }, doer }, sender, null],
    [
      'another session',
      { remaining: null, doer },
      { session: 'other', ref: { adapter: 'hyperneo', id: 'other' } },
      null,
    ],
    [
      'the same id on another daemon',
      { remaining: null, doer },
      { session: 'daemon:d::session:worker', ref: { ...doer, daemon: 'd' } },
      null,
    ],
  ])('a report from %s', (_, todo, from, expected) => {
    expect(planNeoRemainingRecord(todo, from, { items: ['x'], text: ' Did it ' }, 5)).toEqual(
      expected
    );
  });

  test('an answer without a result does not count', () => {
    expect(
      planNeoRemainingRecord({ remaining: { asked }, doer }, sender, { items: [], text: ' ' }, 5)
    ).toBeNull();
  });
});
