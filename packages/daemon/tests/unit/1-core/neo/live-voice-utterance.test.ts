import { describe, expect, test } from 'bun:test';
import {
  echoesSpokenReply,
  sameLiveUtterance,
} from '../../../../src/lib/neo/live-voice-utterance.ts';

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

describe('echoesSpokenReply', () => {
  const reply = 'The build passed. I merged the second branch.';
  test.each<[string, string, string, number | null, boolean]>([
    ['one sentence of a playing reply', 'the build passed', reply, null, true],
    ['a short reply heard whole', 'Done.', 'Done.', null, true],
    [
      'a short phrase of a playing reply',
      'Hello there',
      'Hello there. How can I help?',
      null,
      true,
    ],
    ['a short word that is only part of the reply', 'merged', reply, null, false],
    ['the human speaking over the reply', 'Stop and open the logs.', reply, null, false],
    ['part of the reply just after it ended', 'I merged the second branch', reply, 1500, true],
    ['the same words after the window', 'The build passed.', reply, 2500, false],
  ])('%s', (_name, text, spoken, endedAgoMs, echo) => {
    expect(echoesSpokenReply(text, [{ text: spoken, endedAgoMs }])).toBe(echo);
  });
});
