// @ts-nocheck
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../connection-manager', () => ({
  connectionManager: { getHubIfConnected: vi.fn(() => null) },
}));

import {
  planVoiceCaptureRecovery,
  recoverAbandonedVoiceCaptures,
  VOICE_CAPTURE_ABANDONED_MS,
} from '../voice-audio-outbox.ts';
import * as audioStore from '../voice-audio-store.ts';
import {
  appendVoiceCaptureBlock,
  getVoiceRecord,
  listVoiceCaptureBlocks,
  resetVoiceAudioStore,
  VOICE_RECORD_MAX_AGE_MS,
} from '../voice-audio-store.ts';

const NOW = 1_000_000;

function pcm(...samples: number[]): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  samples.forEach((sample, index) => view.setInt16(index * 2, sample, true));
  return bytes;
}

function block(captureId: string, seq: number, samples: number[], writtenAt = NOW - 60_000) {
  return { captureId, seq, sessionId: 'neo:s', writtenAt, pcm: pcm(...samples) };
}

function wavSamples(entry: { audioBase64: string }): number[] {
  const bytes = Uint8Array.from(atob(entry.audioBase64), (char) => char.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  const samples: number[] = [];
  for (let offset = 44; offset < bytes.length; offset += 2)
    samples.push(view.getInt16(offset, true));
  return samples;
}

describe('planVoiceCaptureRecovery', () => {
  it.each([
    ['the live capture', [block('a', 1, [9000])], 'a', [], []],
    [
      'a capture written to recently',
      [block('a', 1, [9000]), block('a', 2, [9000], NOW - VOICE_CAPTURE_ABANDONED_MS + 1)],
      null,
      [],
      [],
    ],
    ['a silent abandoned capture', [block('a', 1, [0, 1])], null, [], ['a']],
    ['an abandoned capture', [block('a', 1, [9000])], null, ['a'], ['a']],
    [
      'a capture past the record retention',
      [block('a', 1, [9000], NOW - VOICE_RECORD_MAX_AGE_MS)],
      null,
      [],
      ['a'],
    ],
  ])('handles %s', (_name, blocks, live, recovered, removed) => {
    const plan = planVoiceCaptureRecovery(blocks, live, NOW);
    expect(plan.entries.map((entry) => entry.id)).toEqual(recovered);
    expect(plan.captureIds).toEqual(removed);
  });

  it('joins blocks in capture order into one 16 kHz draft recording', () => {
    const plan = planVoiceCaptureRecovery(
      [block('a', 2, [300, 400]), block('a', 1, [100, -16384], NOW - 61_000)],
      null,
      NOW
    );
    expect(plan.entries).toHaveLength(1);
    const [entry] = plan.entries;
    expect(entry).toMatchObject({
      id: 'a',
      sessionId: 'neo:s',
      mimeType: 'audio/wav',
      intent: 'draft',
      createdAt: NOW - 61_000,
      peakLevel: 0.5,
    });
    expect(wavSamples(entry)).toEqual([100, -16384, 300, 400]);
  });
});

describe('recoverAbandonedVoiceCaptures', () => {
  beforeEach(() => {
    resetVoiceAudioStore();
    globalThis.indexedDB = new IDBFactory();
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  });
  afterEach(() => {
    resetVoiceAudioStore();
    globalThis.indexedDB = undefined;
    vi.unstubAllGlobals();
  });

  it('turns an abandoned capture into a pending recording and removes its blocks', async () => {
    const now = Date.now();
    await appendVoiceCaptureBlock(block('gone', 1, [12000], now - 60_000));
    await appendVoiceCaptureBlock(block('live', 1, [12000], now - 60_000));

    expect(await recoverAbandonedVoiceCaptures('live', now)).toBe(1);

    expect(wavSamples(await getVoiceRecord('gone'))).toEqual([12000]);
    expect((await listVoiceCaptureBlocks()).map((b) => b.captureId)).toEqual(['live']);
  });

  it('keeps the blocks when the recording cannot be stored', async () => {
    const now = Date.now();
    await appendVoiceCaptureBlock(block('gone', 1, [12000], now - 60_000));
    vi.spyOn(audioStore, 'putVoiceRecord').mockResolvedValueOnce(false);

    expect(await recoverAbandonedVoiceCaptures(null, now)).toBe(0);

    expect(await getVoiceRecord('gone')).toBeNull();
    expect((await listVoiceCaptureBlocks()).map((b) => b.captureId)).toEqual(['gone']);
  });
});
