import { describe, expect, it } from 'vitest';
import {
  decideRecording,
  settleRecording,
} from '../../../../src/lib/voice/recording-transcription';
import type { VoiceTranscribeOutcome } from '../../../../src/lib/voice/transcribe-pipeline';

const refused: VoiceTranscribeOutcome = {
  action: 'failed',
  error: 'ECONNREFUSED: Unable to connect. Is the computer able to access the url?',
};
const transcript: VoiceTranscribeOutcome = { action: 'transcribed', text: 'hello' };

describe('decideRecording', () => {
  it.each([
    ['a new recording is reserved', null, { value: 'reserve' }],
    [
      'an ECONNREFUSED failure is sent again',
      { hash: 'a', outcome: refused, dispatched: false },
      { value: 'send' },
    ],
    [
      'a failure stored by an older daemon (still dispatched) is sent again',
      { hash: 'a', outcome: refused, dispatched: true },
      { value: 'send' },
    ],
    [
      'a preflight refusal is sent again',
      {
        hash: 'a',
        outcome: { action: 'denied', message: 'rate limit exceeded' },
        dispatched: false,
      },
      { value: 'send' },
    ],
    [
      'a reservation interrupted before dispatch is sent',
      { hash: 'a', outcome: null, dispatched: false },
      { value: 'send' },
    ],
    [
      'a saved transcript is reused',
      { hash: 'a', outcome: transcript, dispatched: true },
      { reason: transcript },
    ],
  ] as const)('%s', (_name, saved, expected) => {
    expect(decideRecording(saved, { hash: 'a' })).toEqual(expected);
  });

  it('refuses different audio under the same id', () => {
    const decision = decideRecording(
      { hash: 'b', outcome: transcript, dispatched: true },
      { hash: 'a' }
    );
    expect(decision).toMatchObject({ reason: { action: 'denied' } });
  });

  it('never resends a dispatch whose result was never saved', () => {
    const decision = decideRecording({ hash: 'a', outcome: null, dispatched: true }, { hash: 'a' });
    expect(decision).toMatchObject({
      reason: { action: 'failed', error: expect.stringContaining('unconfirmed') },
    });
  });
});

describe('settleRecording', () => {
  it.each([
    ['keeps a transcript final', transcript, true, true, false],
    ['releases an ECONNREFUSED failure', refused, true, false, true],
    [
      'releases a failure after the request was sent',
      { action: 'failed', error: 'HTTP 503' },
      true,
      true,
      true,
    ],
    ['leaves a row it never claimed untouched', refused, false, false, false],
  ] as const)('%s', (_name, outcome, claimed, dispatched, release) => {
    expect(settleRecording({ outcome, claimed, dispatched })).toBe(release);
  });
});
