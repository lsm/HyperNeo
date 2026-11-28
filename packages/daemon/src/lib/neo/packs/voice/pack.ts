import { NEO_PACK_VOICE_INSTRUCTIONS } from '@hyperneo/prompts';
import type { NeoPack, NeoPackBrief, NeoPackPreferenceDeclaration } from '../../pack-contract.ts';

const provider: NeoPackPreferenceDeclaration = {
  label: { en: 'Voice provider', 'zh-Hans': '语音服务' },
  question: {
    en: 'Which voice service should HyperNeo use?',
    'zh-Hans': 'HyperNeo 使用哪个语音服务？',
  },
  valueLabels: {
    openai: { en: 'OpenAI', 'zh-Hans': 'OpenAI' },
    deepgram: { en: 'Deepgram', 'zh-Hans': 'Deepgram' },
  },
  scope: 'global',
  type: { kind: 'enum', values: ['openai', 'deepgram'] },
  default: 'openai',
  ask: 'Which voice service should HyperNeo use?',
};

export const VOICE_PACK_BRIEF: NeoPackBrief = {
  id: 'voice',
  describe: 'Voice provider choice for recorded voice, live voice and spoken replies.',
  guidance: NEO_PACK_VOICE_INSTRUCTIONS,
  alwaysEnabled: true,
};

export function createVoicePack(): NeoPack {
  return {
    ...VOICE_PACK_BRIEF,
    preferences: { provider },
    instructions: () => NEO_PACK_VOICE_INSTRUCTIONS,
  };
}
