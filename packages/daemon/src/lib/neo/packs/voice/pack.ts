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

const partSetting = (
  label: NeoPackPreferenceDeclaration['label'],
  question: NeoPackPreferenceDeclaration['label']
): NeoPackPreferenceDeclaration => ({
  label,
  question,
  valueLabels: {},
  scope: 'global',
  type: { kind: 'text' },
  default: '',
  ask: question.en,
});

const partSettings = {
  recordedModel: partSetting(
    { en: 'Recorded voice model', 'zh-Hans': '录音转写模型' },
    { en: 'Which model should transcribe recorded voice?', 'zh-Hans': '录音转写使用哪个模型？' }
  ),
  speechModel: partSetting(
    { en: 'Speech model', 'zh-Hans': '语音朗读模型' },
    { en: 'Which model should speak replies?', 'zh-Hans': '朗读回复使用哪个模型？' }
  ),
  speechVoice: partSetting(
    { en: 'Speech voice', 'zh-Hans': '朗读声音' },
    { en: 'Which voice should speak replies?', 'zh-Hans': '朗读回复使用哪个声音？' }
  ),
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
    preferences: { provider, ...partSettings },
    instructions: () => NEO_PACK_VOICE_INSTRUCTIONS,
  };
}
