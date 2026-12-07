import { describe, expect, it } from 'vitest';
import { neoVoiceAdoption, neoVoiceClearExpected } from '../neo-voice-adoption.ts';

const sessionId = 'neo-1';
const draft = 'buy oat milk';
const adopted = { sessionId, draft };

describe('neoVoiceAdoption', () => {
  const input = { sessionId, daemonDraft: ` ${draft} `, composer: '', adopted: null };

  it('ignores a whitespace-only daemon draft', () => {
    expect(neoVoiceAdoption({ ...input, daemonDraft: ' \n ' })).toBeNull();
  });

  it('ignores a draft already adopted for this session', () => {
    expect(neoVoiceAdoption({ ...input, adopted })).toBeNull();
  });

  it('leaves typed composer text in place', () => {
    expect(neoVoiceAdoption({ ...input, composer: 'typed text' })).toBeNull();
  });

  it('offers the trimmed daemon draft to an empty composer', () => {
    expect(neoVoiceAdoption(input)).toEqual({ adopt: draft });
  });
});

describe('neoVoiceClearExpected', () => {
  const input = { enabled: true, sessionId, adopted, composer: '' };

  it('ignores a draft adopted for another session', () => {
    expect(neoVoiceClearExpected({ ...input, sessionId: 'neo-2' })).toBeNull();
  });

  it('leaves the daemon draft in place while there is composer text', () => {
    expect(neoVoiceClearExpected({ ...input, composer: 'typed text' })).toBeNull();
  });

  it('returns the adopted draft to compare when the composer is empty', () => {
    expect(neoVoiceClearExpected(input)).toBe(draft);
  });
});
