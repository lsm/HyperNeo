import { describe, expect, test } from 'bun:test';
import {
  planCodingTerminalEvents,
  type CodingLedgerRow,
  type CodingPrState,
} from '../../../../src/lib/neo/packs/coding/pr-ledger.ts';

const row = (state: CodingPrState, closedAt: number | null = null): CodingLedgerRow => ({
  repo: 'o/r',
  number: 7,
  title: 'PR',
  branch: 'work',
  head: 'a'.repeat(40),
  state,
  closedAt,
});
const plan = (rows: CodingLedgerRow[], before: [number, CodingPrState][] = []) =>
  planCodingTerminalEvents({ rows, before: new Map(before), activatedAt: 100 });

describe('planCodingTerminalEvents', () => {
  test('plans nothing for an unchanged state', () => {
    expect(plan([row('open')], [[7, 'open']])).toEqual({ events: [], transitions: [] });
  });

  test('plans an event and a transition from the known prior state', () => {
    const merged = row('merged', 150);
    expect(plan([merged], [[7, 'open']])).toEqual({
      events: [{ ...merged, from: 'open' }],
      transitions: [{ ...merged, from: 'open' }],
    });
  });

  test('plans only an event for a new row merged after activation', () => {
    const merged = row('merged', 150);
    expect(plan([merged])).toEqual({ events: [{ ...merged, from: 'merged' }], transitions: [] });
  });

  test('plans nothing for a new row merged before activation or without a close time', () => {
    expect(plan([row('merged', 50)])).toEqual({ events: [], transitions: [] });
    expect(plan([row('closed')])).toEqual({ events: [], transitions: [] });
  });

  test('plans nothing for a new open row', () => {
    expect(plan([row('open')])).toEqual({ events: [], transitions: [] });
  });
});
