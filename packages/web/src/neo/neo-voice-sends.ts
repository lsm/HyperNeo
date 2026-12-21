import { signal } from '@preact/signals';
import type { VoiceRecordEntry } from '../lib/voice/voice-audio-store.ts';
import type { NeoPendingAsk } from './neo-intake.ts';

export const neoVoiceSends = signal<readonly NeoPendingAsk[]>([]);

export function showNeoVoiceSend(
  record: Pick<VoiceRecordEntry, 'id' | 'sessionId' | 'sendContext' | 'previewContext' | 'door'>,
  text: string,
  voice: NonNullable<NeoPendingAsk['voice']>
): void {
  if (record.door === 'session') return;
  const shown = neoVoiceSends.value.find((ask) => ask.requestId === record.id);
  const row: NeoPendingAsk = {
    requestId: record.id,
    sessionId: record.sessionId,
    text,
    images: record.sendContext?.images ?? [],
    ...(record.sendContext?.videos ? { videos: record.sendContext.videos } : {}),
    ...(record.sendContext?.quote ? { quote: record.sendContext.quote } : {}),
    ...(record.previewContext ? { previewContext: record.previewContext } : {}),
    createdAt: shown?.createdAt ?? new Date().toISOString(),
    state: 'sending',
    voice,
  };
  neoVoiceSends.value = shown
    ? neoVoiceSends.value.map((ask) => (ask === shown ? row : ask))
    : [...neoVoiceSends.value, row];
}

export function markNeoVoiceSend(
  requestId: string,
  state: 'accepted' | 'failed',
  reason?: string
): void {
  neoVoiceSends.value = neoVoiceSends.value.map((ask) =>
    ask.requestId === requestId
      ? { ...ask, state, voice: 'transcribed', ...(reason ? { reason } : {}) }
      : ask
  );
}

export function keepNeoVoiceSends(keep: (ask: NeoPendingAsk) => boolean): void {
  const kept = neoVoiceSends.value.filter(keep);
  if (kept.length !== neoVoiceSends.value.length) neoVoiceSends.value = kept;
}
