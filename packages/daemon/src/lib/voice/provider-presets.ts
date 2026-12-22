import {
  VOICE_PROVIDER_PRESETS,
  type VoicePresetParts,
  type VoiceProvider,
} from '@hyperneo/shared/types/voice-presets';

export function voiceProviderPreset(
  provider: unknown
): { provider: VoiceProvider; parts: VoicePresetParts } | null {
  return provider === 'openai' || provider === 'deepgram'
    ? { provider, parts: VOICE_PROVIDER_PRESETS[provider] }
    : null;
}
