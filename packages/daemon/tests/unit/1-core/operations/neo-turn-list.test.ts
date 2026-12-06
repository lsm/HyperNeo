import { describe, expect, test } from 'bun:test';
import type { NeoStepOwner, NeoStepReason } from '../../../../src/lib/neo/attention/owner.ts';
import {
  NEO_TURN_LIST_BUDGET,
  type NeoTurnEntry,
  neoTurnList,
  planNeoTurnEscalation,
  planNeoTurnList,
  planNeoTurnTold,
  renderNeoTurnList,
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

describe('planNeoTurnList', () => {
  const list = [entry('a', NOW - HOUR)];
  test.each<
    [string, NeoTurnEntry[], number | null, 'compact' | 'prompt' | 'beat', 'show' | 'none']
  >([
    ['empty list on compact', [], null, 'compact', 'none'],
    ['empty list on beat', [], null, 'beat', 'none'],
    ['compact always shows', list, NOW - MINUTE, 'compact', 'show'],
    ['prompt, never shown', list, null, 'prompt', 'show'],
    ['prompt, shown 29 minutes ago', list, NOW - 29 * MINUTE, 'prompt', 'none'],
    ['prompt, shown 30 minutes ago', list, NOW - 30 * MINUTE, 'prompt', 'show'],
    ['beat, never shown', list, null, 'beat', 'show'],
    ['beat, shown 29 minutes ago', list, NOW - 29 * MINUTE, 'beat', 'none'],
    ['beat, shown 2 hours ago', list, NOW - 2 * HOUR, 'beat', 'show'],
  ])('%s', (_name, items, lastShownAt, source, expected) => {
    expect(planNeoTurnList(items, lastShownAt, NOW, source)).toBe(expected);
  });

  const told = [{ id: 'a', since: NOW - HOUR, times: 1 }];
  test.each<[string, NeoTurnEntry[], 'show' | 'none']>([
    ['beat, every step already told', list, 'none'],
    ['beat, a step joined since the last wake', [...list, entry('b', NOW - MINUTE)], 'show'],
    ['beat, a told step came back with a new since', [entry('a', NOW - MINUTE)], 'show'],
  ])('%s, told 1 minute ago', (_name, items, expected) => {
    expect(planNeoTurnList(items, NOW - MINUTE, NOW, 'beat', told)).toBe(expected);
  });
});

describe('planNeoTurnTold', () => {
  test('counts wakes per step and starts over when the step re-enters', () => {
    expect(
      planNeoTurnTold(
        [entry('a', NOW - HOUR), entry('b', NOW - MINUTE), entry('c', NOW)],
        [
          { id: 'a', since: NOW - HOUR, times: 2 },
          { id: 'c', since: NOW - DAY, times: 5 },
          { id: 'gone', since: NOW - DAY, times: 1 },
        ]
      )
    ).toEqual([
      { id: 'a', since: NOW - HOUR, times: 3 },
      { id: 'b', since: NOW - MINUTE, times: 1 },
      { id: 'c', since: NOW, times: 1 },
    ]);
  });
});

describe('renderNeoTurnList', () => {
  test('names each step with its reason and how long it waited; marks new entries', () => {
    expect(
      renderNeoTurnList(
        [
          entry('a', NOW - 2 * DAY - 3 * HOUR, { title: 'Ship it', reason: 'failed' }),
          entry('b', NOW - 5 * HOUR, { title: 'Ask Bo', reason: 'idle_worker' }),
          entry('c', NOW - 12 * MINUTE, { title: 'Write docs' }),
        ],
        NOW
      )
    ).toBe(
      [
        'Steps waiting on your next move (3):',
        '- Todo "Ship it" (a): it failed; waiting 2d.',
        '- Todo "Ask Bo" (b): its worker is idle and nothing is pending; waiting 5h.',
        '- Todo "Write docs" (c): it is ready and the daemon cannot start it; waiting 12m; new.',
      ].join('\n')
    );
  });

  test('stays within the byte budget and ends with an overflow line', () => {
    const list = Array.from({ length: 200 }, (_, index) =>
      entry(`step-${index}`, NOW - HOUR, { title: `步骤 ${'x'.repeat(40)} ${index}` })
    );
    const text = renderNeoTurnList(list, NOW);
    const lines = text.split('\n');
    const shown = lines.filter((line) => line.startsWith('- Todo')).length;
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(NEO_TURN_LIST_BUDGET);
    expect(lines[0]).toBe('Steps waiting on your next move (200):');
    expect(shown).toBeGreaterThan(0);
    expect(lines.at(-1)).toBe(`${200 - shown} more not shown.`);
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
