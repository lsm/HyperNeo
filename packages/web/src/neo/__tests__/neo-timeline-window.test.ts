import type { NeoConversationTimelinePage } from '@hyperneo/shared/types/neo-conversation-timeline';
import { describe, expect, it } from 'vitest';
import {
  placeTimelineEarlier,
  placeTimelineHead,
  type NeoTimelineRow,
  type NeoTimelineState,
} from '../useNeoTimeline.ts';

const conversationId = '10000000-0000-4000-8000-000000000001';
const answer = (n: number): NeoTimelineRow => ({
  kind: 'answer',
  timeMs: n,
  stableId: `q${n}`,
  key: `a${n}`,
  answer: {} as never,
});
const page = (from: number, to: number, hasMore: boolean): NeoConversationTimelinePage => ({
  conversationId,
  rows: Array.from({ length: to - from + 1 }, (_, i) => answer(from + i)),
  firstCursor: `c${from}`,
  lastCursor: `c${to}`,
  hasMore,
});
const state = (from: number, to: number): NeoTimelineState => ({
  conversationId,
  status: 'ready',
  rows: page(from, to, false).rows,
  firstCursor: `c${from}`,
  hasEarlier: from > 1,
});
const times = (value: NeoTimelineState) => value.rows.map((row) => row.timeMs);

describe('placeTimelineHead', () => {
  it('keeps loaded older rows below an overlapping refreshed head', () => {
    const next = placeTimelineHead(state(2, 10), page(8, 12, true));
    expect(times(next)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(next.firstCursor).toBe('c2');
    expect(next.hasEarlier).toBe(true);
  });

  it('drops a row the refreshed head no longer holds', () => {
    const head = page(8, 12, true);
    head.rows.splice(3, 1);
    expect(times(placeTimelineHead(state(1, 10), head))).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12].filter((n) => n !== 11)
    );
  });

  it('resets when the head falls outside the loaded window', () => {
    const next = placeTimelineHead(state(1, 10), page(30, 40, true));
    expect(times(next)).toEqual(Array.from({ length: 11 }, (_, i) => 30 + i));
    expect(next.firstCursor).toBe('c30');
  });

  it('takes a complete head as the whole conversation', () => {
    const next = placeTimelineHead(state(5, 10), page(1, 12, false));
    expect(times(next)).toHaveLength(12);
    expect(next.hasEarlier).toBe(false);
  });
});

describe('placeTimelineEarlier', () => {
  it('prepends the older page without repeating rows', () => {
    const next = placeTimelineEarlier(state(5, 10), page(2, 5, true));
    expect(times(next)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(next.firstCursor).toBe('c2');
    expect(next.hasEarlier).toBe(true);
  });
});
