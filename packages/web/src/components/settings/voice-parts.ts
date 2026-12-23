import type { VoiceSettings } from '@hyperneo/shared';
import { VOICE_PROVIDER_PRESETS } from '@hyperneo/shared/types/voice-presets';

export type VoicePartName = 'recorded' | 'live' | 'speech';
export type VoiceFields = { provider: string; endpoint: string; model: string; voice: string };
export type VoiceService = 'openai' | 'deepgram' | 'custom';

export const EMPTY_VOICE: VoiceSettings = { enabled: false, endpoint: '', model: '' };

export function savedFields(voice: VoiceSettings, part: VoicePartName): VoiceFields {
  const saved: Partial<VoiceFields> =
    part === 'recorded'
      ? (voice.recorded ?? { endpoint: voice.endpoint, model: voice.model })
      : part === 'live'
        ? (voice.live ?? { provider: voice.streamProtocol, endpoint: voice.streamEndpoint })
        : (voice.speech ?? {});
  return {
    provider: saved.provider ?? (part === 'live' ? 'deepgram' : 'openai'),
    endpoint: saved.endpoint ?? '',
    model: saved.model ?? '',
    voice: saved.voice ?? '',
  };
}

export function presetFields(service: 'openai' | 'deepgram', part: VoicePartName): VoiceFields {
  return { model: '', voice: '', ...VOICE_PROVIDER_PRESETS[service][part] };
}

export function serviceOf(fields: VoiceFields, part: VoicePartName): VoiceService {
  for (const service of ['openai', 'deepgram'] as const) {
    const preset = presetFields(service, part);
    if (preset.provider === fields.provider && preset.endpoint === fields.endpoint) return service;
  }
  return 'custom';
}

export function isConfigured(voice: VoiceSettings, part: VoicePartName): boolean {
  const { endpoint, model } = savedFields(voice, part);
  return !!endpoint.trim() && (part !== 'recorded' || !!model.trim());
}

export function isPartOn(voice: VoiceSettings, part: VoicePartName): boolean {
  if (!isConfigured(voice, part)) return false;
  if (part === 'speech') return voice.speech?.enabled !== false;
  return voice.enabled && (part === 'recorded' || voice.mode !== 'batch');
}

export function setPartOn(voice: VoiceSettings, part: VoicePartName, on: boolean): VoiceSettings {
  if (part === 'recorded') return { ...voice, enabled: on };
  if (part === 'live')
    return { ...voice, mode: on ? (voice.mode === 'streaming' ? 'streaming' : 'auto') : 'batch' };
  return {
    ...voice,
    speech: { ...(savedFields(voice, 'speech') as VoiceSettings['speech'])!, enabled: on },
  };
}

export function applyFields(
  voice: VoiceSettings,
  part: VoicePartName,
  edits: Partial<VoiceFields>
): VoiceSettings {
  const { provider, endpoint, model, voice: speaker } = { ...savedFields(voice, part), ...edits };
  const next =
    part === 'recorded'
      ? { ...voice, recorded: { provider, endpoint, model }, endpoint, model }
      : part === 'live'
        ? {
            ...voice,
            live: { provider, endpoint },
            streamProtocol: provider,
            streamEndpoint: endpoint,
          }
        : { ...voice, speech: { provider, endpoint, model, voice: speaker } };
  return setPartOn(next as VoiceSettings, part, true);
}

export function secureHost(endpoint: string): string | null {
  if (!URL.canParse(endpoint.trim())) return null;
  const url = new URL(endpoint.trim());
  return url.protocol === 'https:' || url.protocol === 'wss:' ? url.host : null;
}

export function endpointProblem(endpoint: string, part: VoicePartName): string | null {
  const text = endpoint.trim();
  if (!text) return 'Enter the server address.';
  const url = URL.canParse(text) ? new URL(text) : null;
  if (part === 'live')
    return url && ['ws:', 'wss:'].includes(url.protocol) && url.hostname
      ? null
      : 'Enter a full address that starts with wss:// or ws://.';
  if (!url || !['http:', 'https:'].includes(url.protocol) || !url.hostname)
    return 'Enter a full address that starts with https:// or http://.';
  if (part === 'recorded') return null;
  if (url.search || url.hash || url.username || url.password)
    return 'Enter only the server address, without anything after a ? or #.';
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(url.hostname))
    return 'Use https://. Only a server on this computer may use http://.';
  return null;
}
