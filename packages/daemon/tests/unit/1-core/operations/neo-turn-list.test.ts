import { describe, expect, test } from 'bun:test';
import type { NeoStepOwner, NeoStepReason } from '../../../../src/lib/neo/attention/owner.ts';
import {
  type NeoTurnEntry,
  neoTurnList,
  planNeoTurnEscalation,
} from '../../../../src/lib/neo/attention/turn-list.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = 10 * DAY;

const step = (id: string, title = `Step ${id}`) => ({ id, title });
const entry = (
  id: string,
  since: number,
  { title = `Step ${id}`, reason = 'no_worker' }: { title?: string; reason?: NeoStepReason } = {}
): NeoTurnEntry => ({
  id,
  title,
  reason,
  since,
});

describe('neoTurnList', () => {
  test.each<[string, ReturnType<typeof step>[], [string, NeoStepOwner][], NeoTurnEntry[]]>([
    ['no steps', [], [], []],
    [
      'only steps Neo owns, oldest first',
      [step('a'), step('b'), step('c'), step('d')],
      [
        ['a', { owner: 'neo', reason: 'failed', since: NOW - HOUR }],
        ['b', { owner: 'worker' }],
        ['c', { owner: 'neo', reason: 'idle_worker', since: NOW - DAY }],
        ['d', { owner: 'human' }],
      ],
      [
        entry('c', NOW - DAY, { reason: 'idle_worker' }),
        entry('a', NOW - HOUR, { reason: 'failed' }),
      ],
    ],
    ['a step without an owner stays off', [step('a')], [], []],
    [
      'a step leaves as soon as its owner is no longer Neo',
      [step('a')],
      [['a', { owner: 'daemon' }]],
      [],
    ],
  ])('%s', (_name, steps, owners, expected) => {
    expect(neoTurnList(steps, new Map(owners), NOW)).toEqual(expected);
  });
});

describe('planNeoTurnEscalation', () => {
  const list = [
    { ...entry('old', NOW - DAY), woken: 2 },
    { ...entry('older', NOW - 3 * DAY), woken: 3 },
    { ...entry('young', NOW - DAY + MINUTE), woken: 2 },
    { ...entry('unwoken', NOW - 2 * DAY), woken: 1 },
  ];
  test.each<[string, string[], string[]]>([
    ['one day or more on the list and woken twice, no card yet', [], ['old', 'older']],
    ['a card already opened is not opened again', ['older'], ['old']],
    ['all opened', ['old', 'older'], []],
  ])('%s', (_name, opened, expected) => {
    expect(planNeoTurnEscalation(list, new Set(opened), NOW).map((item) => item.id)).toEqual(
      expected
    );
  });
});
