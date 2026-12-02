import { describe, expect, test } from 'bun:test';
import {
  buildMemoryReviewMessage,
  buildNeoMemoryReview,
  selectReviewWindow,
} from '../../../../src/lib/neo/memory-review.ts';

const nightly = { hour: 3, timeZone: 'America/New_York' };
const midday = new Date('2026-12-02T17:00:00Z'); // 12:00 in New York
const night = new Date('2026-12-02T08:20:00Z'); // 03:20 in New York

function asks(from: number, count: number, text = (n: number) => `message ${n}`) {
  return Array.from({ length: count }, (_, i) => ({
    sequence: from + i,
    content: text(from + i),
  }));
}

function memories(count: number) {
  return Array.from({ length: count }, (_, i) => ({ key: `key-${i}`, content: `content ${i}` }));
}

describe('selectReviewWindow', () => {
  test('waits until n messages arrive after the cursor', () => {
    expect(selectReviewWindow(asks(1, 25), 6, 20, midday, nightly)).toBeNull();
    expect(selectReviewWindow(asks(1, 25), 5, 20, midday, nightly)).toEqual({
      due: 'count',
      upTo: 25,
    });
  });

  test('reviews any unreviewed message during the nightly hour', () => {
    expect(selectReviewWindow(asks(1, 3), 2, 20, night, nightly)).toEqual({
      due: 'nightly',
      upTo: 3,
    });
    expect(selectReviewWindow(asks(1, 3), 3, 20, night, nightly)).toBeNull();
    expect(
      selectReviewWindow(asks(1, 3), 2, 20, new Date('2026-12-02T09:00:00Z'), nightly)
    ).toBeNull();
  });
});

describe('buildMemoryReviewMessage', () => {
  test('lists human words, existing memories and the save rules', () => {
    const message = buildMemoryReviewMessage(
      [
        { sequence: 7, content: [{ type: 'text', text: 'Always reply in English.' }] },
        {
          sequence: 8,
          content:
            'Use the build host <reference kind="card">worker report text</reference> for builds',
        },
      ],
      [{ key: 'language', content: 'Chinese in private repos' }]
    );
    expect(message).toContain('- language: Chinese in private repos');
    expect(message).toContain('Always reply in English.');
    expect(message).toContain('Use the build host  for builds');
    expect(message).not.toContain('worker report text');
    expect(message).toContain('30 days');
    expect(message).toContain('memory.delete');
  });

  test('caps each message at 1500 characters', () => {
    const message = buildMemoryReviewMessage(
      asks(1, 1, () => 'x'.repeat(2000)),
      []
    );
    expect(message).toContain(`${'x'.repeat(1500)}…`);
    expect(message).not.toContain('x'.repeat(1501));
  });

  test('switches from the full list to memory.search above 200 entries', () => {
    expect(buildMemoryReviewMessage(asks(1, 1), memories(200))).toContain('- key-199: content 199');
    const large = buildMemoryReviewMessage(asks(1, 1), memories(201));
    expect(large).not.toContain('key-0');
    expect(large).toContain('memory.search');
  });
});

describe('buildNeoMemoryReview', () => {
  test('returns the window and message once 20 messages are waiting', () => {
    const review = buildNeoMemoryReview(asks(1, 20), 0, [], midday);
    expect(review).toMatchObject({ due: 'count', upTo: 20 });
    expect(typeof review === 'object' && review.message).toContain('message 20');
  });

  test('returns not_due and builds nothing below the threshold', () => {
    expect(buildNeoMemoryReview(asks(1, 19), 0, [], midday)).toBe('not_due');
  });

  test('leaves already reviewed messages out of the message', () => {
    const review = buildNeoMemoryReview(asks(1, 40), 20, [], midday);
    expect(typeof review === 'object' && review.message).not.toContain('[20]');
    expect(typeof review === 'object' && review.message).toContain('[21] message 21');
  });
});
