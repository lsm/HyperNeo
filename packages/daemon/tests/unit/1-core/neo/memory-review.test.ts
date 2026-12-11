import { describe, expect, test } from 'bun:test';
import {
  buildNeoMemoryReview,
  type ReviewAsk,
  type ReviewMemory,
} from '../../../../src/lib/neo/memory-review.ts';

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

function reviewMessage(
  waiting: readonly ReviewAsk[],
  saved: readonly ReviewMemory[],
  rules: string
) {
  const todos = Array.from({ length: 5 }, (_, i) => ({
    title: `Todo ${i + 1}`,
    endState: 'done',
    finishedAt: night.getTime() - 1,
  }));
  return buildNeoMemoryReview(waiting, saved, rules, { todos, cards: [] }, 'en');
}

describe('buildNeoMemoryReview message', () => {
  test('lists human words, existing memories and the save rules', () => {
    const message = reviewMessage(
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
    const message = reviewMessage(
      asks(1, 1, () => 'x'.repeat(2000)),
      [],
      ''
    );
    expect(message).toContain(`${'x'.repeat(1500)}…`);
    expect(message).not.toContain('x'.repeat(1501));
  });

  test('never cuts a character in half at the cap', () => {
    const message = reviewMessage(
      asks(1, 1, () => `${'x'.repeat(1499)}😀yy`),
      [],
      ''
    );
    expect(message).toContain(`${'x'.repeat(1499)}😀…`);
  });

  test('switches from the full list to memory.search above 200 entries', () => {
    expect(reviewMessage(asks(1, 1), memories(200), '')).toContain('- key-199: content 199');
    const large = reviewMessage(asks(1, 1), memories(201), '');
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
      const message = reviewMessage(asks(1, 1), [], rules);
      for (const text of shows) expect(message).toContain(text);
      for (const text of hides) expect(message).not.toContain(text);
      expect(message).toContain('Do not save a standing rule again as a memory.');
      expect(message).toContain('single neo.rule.ask call');
    }
  );
});

test('renders an empty brief and asks the child to file a report', () => {
  const brief = buildNeoMemoryReview([], [], '', { todos: [], cards: [] }, 'zh-Hans');
  expect(brief).toContain('Human messages in the review window (0)');
  expect(brief).toContain('Finished todos in the review window (0)');
  expect(brief).toContain('Answered cards in the review window (0)');
  expect(brief).toContain('Call memory.review.done with summaries and full details');
});

test.each([
  ['en', 'in English', '"you", never "the human"'],
  ['zh-Hans', 'in Simplified Chinese', '"你", never "人类"'],
] as const)(
  'asks for short plain summaries in the human’s language (%s)',
  (locale, words, address) => {
    const brief = buildNeoMemoryReview([], [], '', { todos: [], cards: [] }, locale);
    expect(brief).toContain(words);
    expect(brief).toContain(address);
    expect(brief).toContain('400 characters');
    expect(brief).toContain('no refusal codes, internal step names, ids or bare numbers');
    expect(brief).toContain('no process terms such as false wait, cross-model review');
    expect(brief).toContain('Suspicious holds only what the reader should know or act on');
  }
);
