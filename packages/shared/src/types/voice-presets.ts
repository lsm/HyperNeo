import type { VoiceLivePart, VoiceRecordedPart, VoiceSpeechPart } from './settings.ts';

export type VoiceProvider = 'openai' | 'deepgram';
export type VoicePresetParts = {
  recorded: VoiceRecordedPart;
  live: VoiceLivePart;
  speech: VoiceSpeechPart;
};

export const VOICE_PROVIDER_PRESETS: Record<VoiceProvider, VoicePresetParts> = {
  openai: {
    recorded: {
      provider: 'openai',
      endpoint: 'https://api.openai.com/v1/audio/transcriptions',
      model: 'gpt-4o-transcribe',
    },
    live: { provider: 'openai-realtime', endpoint: 'wss://api.openai.com/v1/realtime' },
    speech: {
      provider: 'openai',
      endpoint: 'https://api.openai.com',
      model: 'gpt-4o-mini-tts',
      voice: 'alloy',
    },
  },
  deepgram: {
    recorded: {
      provider: 'deepgram',
      endpoint: 'https://api.deepgram.com/v1/listen',
      model: 'nova-3',
    },
    live: { provider: 'deepgram', endpoint: 'wss://api.deepgram.com/v1/listen?model=nova-3' },
    speech: {
      provider: 'deepgram',
      endpoint: 'https://api.deepgram.com',
      model: 'aura-2-thalia-en',
    },
  },
};
