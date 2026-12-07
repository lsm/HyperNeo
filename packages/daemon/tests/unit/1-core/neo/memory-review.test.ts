import { describe, expect, test } from 'bun:test';
import {
  buildMemoryReviewMessage,
  buildNeoMemoryReview,
  selectReviewWindow,
} from '../../../../src/lib/neo/memory-review.ts';

const nightly = { hour: 3, timeZone: 'America/New_York' };
const midday = new Date('2026-12-02T17:00:00Z');
const night = new Date('2026-12-02T08:20:00Z');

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
      [{ key: 'language', content: 'Chinese in private repos' }],
      ''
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
      [],
      ''
    );
    expect(message).toContain(`${'x'.repeat(1500)}…`);
    expect(message).not.toContain('x'.repeat(1501));
  });

  test('never cuts a character in half at the cap', () => {
    const message = buildMemoryReviewMessage(
      asks(1, 1, () => `${'x'.repeat(1499)}😀yy`),
      [],
      ''
    );
    expect(message).toContain(`${'x'.repeat(1499)}😀…`);
  });

  test('switches from the full list to memory.search above 200 entries', () => {
    expect(buildMemoryReviewMessage(asks(1, 1), memories(200), '')).toContain(
      '- key-199: content 199'
    );
    const large = buildMemoryReviewMessage(asks(1, 1), memories(201), '');
    expect(large).not.toContain('key-0');
    expect(large).toContain('memory.search');
  });

  test.each([
    {
      rules: '- Reply in English in public repos.',
      shows: ['Standing rules:\n- Reply in English in public repos.'],
      hides: ['Standing rules: none'],
    },
    { rules: '', shows: ['Standing rules: none'], hides: ['Standing rules:\n'] },
    { rules: '  \n ', shows: ['Standing rules: none'], hides: ['Standing rules:\n'] },
  ])(
    'shows standing rules $rules and routes lasting rules to neo.rule.ask',
    ({ rules, shows, hides }) => {
      const message = buildMemoryReviewMessage(asks(1, 1), [], rules);
      for (const text of shows) expect(message).toContain(text);
      for (const text of hides) expect(message).not.toContain(text);
      expect(message).toContain('Do not save a standing rule again as a memory.');
      expect(message).toContain('propose it with neo.rule.ask');
      expect(message).toContain('preferences, environment facts and lessons go to memory.save');
    }
  );
});

describe('buildNeoMemoryReview', () => {
  test('returns the window and message once 20 messages are waiting', () => {
    const review = buildNeoMemoryReview(asks(1, 20), 0, [], '- Rule one.', midday);
    expect(review).toMatchObject({ due: 'count', upTo: 20 });
    expect(typeof review === 'object' && review.message).toContain('message 20');
    expect(typeof review === 'object' && review.message).toContain('- Rule one.');
  });

  test('returns not_due and builds nothing below the threshold', () => {
    expect(buildNeoMemoryReview(asks(1, 19), 0, [], '', midday)).toBe('not_due');
  });

  test('leaves already reviewed messages out of the message', () => {
    const review = buildNeoMemoryReview(asks(1, 40), 20, [], '', midday);
    expect(typeof review === 'object' && review.message).not.toContain('[20]');
    expect(typeof review === 'object' && review.message).toContain('[21] message 21');
  });
});

describe('buildNeoMemoryReview with nightly inputs', () => {
  const firstTry = new Date('2026-12-02T08:05:00Z');
  const nextNight = new Date('2026-12-03T08:00:00Z');
  const context = { lastRunAt: null, lastTryOn: null, todos: [], cards: [] };

  test('requires five visible inputs and the 03:00 Eastern hour', () => {
    const atThree = new Date('2026-12-02T08:00:00Z');
    const mixed = [
      ...asks(1, 4),
      { sequence: 5, content: '<reference kind="card">ref only</reference>' },
      {
        sequence: 6,
        content: [
          {
            type: 'image' as const,
            source: { type: 'url' as const, url: 'https://example.com/image.png' },
          },
        ],
      },
    ];
    expect(buildNeoMemoryReview(mixed, 0, [], '', atThree, context)).toBe('not_due');
    expect(buildNeoMemoryReview(asks(1, 20), 0, [], '', midday, context)).toBe('not_due');
    const review = buildNeoMemoryReview([...mixed, ...asks(7, 1)], 0, [], '', atThree, context);
    expect(review).toMatchObject({ due: 'nightly', upTo: 7 });
    const message = typeof review === 'object' ? review.message : '';
    expect(message).toContain('Human messages since the last review (5)');
    expect(message).not.toContain('ref only');
  });

  test('uses finished todos and answered cards after the completed cutoff', () => {
    const cutoff = night.getTime() - 1000;
    const todos = Array.from({ length: 5 }, (_, i) => ({
      title: `Todo ${i + 1}`,
      endState: 'done',
      finishedAt: cutoff + 1,
    }));
    const review = buildNeoMemoryReview([], 9, [], '', night, { ...context, todos });
    expect(review).toMatchObject({ due: 'nightly', upTo: 9 });
    expect(typeof review === 'object' && review.message).toContain('Todo 5');

    const mixed = buildNeoMemoryReview([], 9, [], '', night, {
      ...context,
      lastRunAt: cutoff,
      todos: [
        { title: 'Already reviewed', endState: 'done', finishedAt: cutoff },
        ...todos.slice(0, 4),
      ],
      cards: [{ question: 'Use this setting?', answer: 'Always', answeredAt: cutoff + 1 }],
    });
    const message = typeof mixed === 'object' ? mixed.message : '';
    expect(message).toContain('Finished todos since the last review (4)');
    expect(message).toContain('Todo 4');
    expect(message).toContain('done');
    expect(message).toContain('Answered cards since the last review (1)');
    expect(message).toContain('Use this setting?');
    expect(message).toContain('Always');
    expect(message).not.toContain('Already reviewed');
  });

  test('carries inputs forward after a quiet night or an incomplete try', () => {
    expect(buildNeoMemoryReview(asks(1, 3), 0, [], '', firstTry, context)).toBe('not_due');
    const carried = buildNeoMemoryReview(asks(1, 6), 0, [], '', nextNight, context);
    expect(carried).toMatchObject({ due: 'nightly', upTo: 6 });
    const message = typeof carried === 'object' ? carried.message : '';
    expect(message).toContain('Human messages since the last review (6)');
    expect(message).toContain('[1] message 1');
    expect(message).toContain('[6] message 6');

    const tried = { ...context, lastTryOn: '2026-12-02' };
    expect(buildNeoMemoryReview(asks(1, 5), 0, [], '', night, tried)).toBe('not_due');
    const completed = { ...tried, lastRunAt: firstTry.getTime() };
    expect(buildNeoMemoryReview(asks(1, 10), 5, [], '', night, completed)).toBe('not_due');
    const retried = buildNeoMemoryReview(asks(1, 6), 0, [], '', nextNight, tried);
    expect(retried).toEqual(carried);
  });

  test('reviews rules, asks for dated evidence and ends with completion', () => {
    const review = buildNeoMemoryReview(
      asks(1, 5).map((ask) => ({ ...ask, createdAt: '2026-12-02T07:00:00Z' })),
      0,
      [{ key: 'language', content: 'Use English' }],
      '- Rule one.',
      night,
      context
    );
    const message = typeof review === 'object' ? review.message : '';
    expect(message).toContain('Review every standing rule');
    expect(message).toContain('- Rule one.');
    expect(message).toContain('- language: Use English');
    expect(message).toContain('2026-12-02');
    expect(message).toContain('earlier day');
    expect(message).toContain('neo.ask.search');
    expect(message).toContain('neo.conversation.asks.read');
    expect(message).toContain('single neo.rule.ask call');
    expect(message).toContain('Keep the memory until the human applies');
    expect(
      message.endsWith('Call memory.review.done with no input when the review is complete.')
    ).toBe(true);
  });
});
