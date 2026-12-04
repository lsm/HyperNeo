import { describe, expect, test } from 'bun:test';
import {
  settleCodingLedgerRows,
  type CodingLedgerRow,
  type CodingPrState,
} from '../../../../src/lib/neo/packs/coding/pr-ledger.ts';

const head = 'a'.repeat(40);
const row = (state: CodingPrState, over: Partial<CodingLedgerRow> = {}): CodingLedgerRow => ({
  repo: 'o/r',
  number: 7,
  title: 'PR',
  branch: 'work',
  head,
  state,
  closedAt: null,
  ...over,
});
const base = {
  before: new Map<number, CodingPrState>(),
  failedThreads: [] as number[],
  handedOff: [] as { repo: string; number: number; head: string }[],
  needsHuman: (_repo: string) => false,
};
const states = (rows: CodingLedgerRow[]) => rows.map((settled) => settled.state);

describe('settleCodingLedgerRows', () => {
  test('keeps the prior state of an open row whose thread read failed', () => {
    expect(
      states(
        settleCodingLedgerRows({
          ...base,
          rows: [row('approved_green')],
          before: new Map([[7, 'changes_requested']]),
          failedThreads: [7],
        })
      )
    ).toEqual(['changes_requested']);
  });

  test('keeps a precedence state over the prior state when the thread read failed', () => {
    expect(
      states(
        settleCodingLedgerRows({
          ...base,
          rows: [row('failing')],
          before: new Map([[7, 'changes_requested']]),
          failedThreads: [7],
        })
      )
    ).toEqual(['failing']);
  });

  test('uses the new state when the row was previously merged', () => {
    expect(
      states(
        settleCodingLedgerRows({
          ...base,
          rows: [row('approved_green')],
          before: new Map([[7, 'merged']]),
          failedThreads: [7],
        })
      )
    ).toEqual(['approved_green']);
  });

  test('holds a handed-off head for a human when policy needs one', () => {
    expect(
      states(
        settleCodingLedgerRows({
          ...base,
          rows: [row('approved_green')],
          handedOff: [{ repo: 'o/r', number: 7, head }],
          needsHuman: (repo) => repo === 'o/r',
        })
      )
    ).toEqual(['waiting_human']);
  });

  test('leaves a row unchanged when a different head was handed off', () => {
    expect(
      states(
        settleCodingLedgerRows({
          ...base,
          rows: [row('approved_green')],
          handedOff: [{ repo: 'o/r', number: 7, head: 'b'.repeat(40) }],
          needsHuman: () => true,
        })
      )
    ).toEqual(['approved_green']);
  });
});
