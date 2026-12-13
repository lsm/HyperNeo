import { describe, expect, test } from 'bun:test';
import { sameLiveUtterance } from '../../../../src/lib/neo/live-voice-utterance.ts';

const sentence = 'Please check the build on the second branch';

describe('sameLiveUtterance', () => {
  test.each([
    [
      'equal words with other punctuation and case',
      'please check the build, on the second branch!',
      500,
      true,
    ],
    ['one microphone caught a few more words', `${sentence} now`, 1500, true],
    ['the same words after the window', sentence, 2500, false],
    ['different words', 'Open the pull request', 100, false],
  ])('%s', (_name, text, ageMs, same) => {
    expect(sameLiveUtterance(text, { content: sentence, ageMs })).toBe(same);
  });

  test('keeps a short answer contained in the previous sentence', () => {
    expect(sameLiveUtterance('yes', { content: 'yes, check the build please', ageMs: 300 })).toBe(
      false
    );
  });

  test('keeps a turn that carries an image', () => {
    const image = {
      type: 'image' as const,
      source: { type: 'base64' as const, media_type: 'image/png' as const, data: '' },
    };
    expect(
      sameLiveUtterance([{ type: 'text', text: sentence }, image], {
        content: sentence,
        ageMs: 100,
      })
    ).toBe(false);
  });

  test('keeps the first message of a conversation', () => {
    expect(sameLiveUtterance(sentence, null)).toBe(false);
  });
});
