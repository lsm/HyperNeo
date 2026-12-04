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
const input = (rows: CodingLedgerRow[], before: [number, CodingPrState][] = []) => ({
  rows,
  before: new Map(before),
  activatedAt: 100,
});

describe('planCodingTerminalEvents', () => {
  test('plans nothing for an unchanged state', () => {
    expect(
      planCodingTerminalEvents(input([row('waiting_review')], [[7, 'waiting_review']]))
    ).toEqual({
      events: [],
      transitions: [],
    });
  });

  test('plans an event and a transition from the known prior state', () => {
    const merged = row('merged', 150);
    expect(planCodingTerminalEvents(input([merged], [[7, 'waiting_review']]))).toEqual({
      events: [{ ...merged, from: 'waiting_review' }],
      transitions: [{ ...merged, from: 'waiting_review' }],
    });
  });

  test('plans only an event for a new row merged after activation', () => {
    const merged = row('merged', 150);
    expect(planCodingTerminalEvents(input([merged]))).toEqual({
      events: [{ ...merged, from: 'merged' }],
      transitions: [],
    });
  });

  test('plans nothing for a new row merged before activation or without a close time', () => {
    expect(planCodingTerminalEvents(input([row('merged', 50)]))).toEqual({
      events: [],
      transitions: [],
    });
    expect(planCodingTerminalEvents(input([row('closed')]))).toEqual({
      events: [],
      transitions: [],
    });
  });

  test('plans nothing for a new open review row', () => {
    expect(planCodingTerminalEvents(input([row('waiting_review')]))).toEqual({
      events: [],
      transitions: [],
    });
  });
});
