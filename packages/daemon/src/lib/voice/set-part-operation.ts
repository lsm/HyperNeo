import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { GlobalSettings } from '@hyperneo/shared';
import { neoToolDescription } from '@hyperneo/prompts';
import { defineOperation } from '../operations/registry.ts';
import type { DbGateway } from '../../storage/db-gateway/db-gateway.ts';
import {
  voiceProviderPresetWrites,
  type VoicePartSetting,
} from '../../storage/repositories/global-settings-writes.ts';

const Setting = z.enum(['recordedModel', 'speechModel', 'speechVoice']);
const Result = z.union([
  z.object({ accepted: z.literal(true), setting: Setting, changed: z.boolean() }),
  z.object({
    accepted: z.literal(false),
    reason: z.enum(['value_not_chosen', 'part_not_configured', 'settings_changed_since_answer']),
  }),
]);
type Result = z.infer<typeof Result>;
type Input = { setting: VoicePartSetting };
type Outcome =
  | { reason: 'value_not_chosen' | 'part_not_configured' | 'settings_changed_since_answer' }
  | { value: { settings: GlobalSettings | null } };

export function createVoiceSetPartOperation(
  gateway: Pick<DbGateway, 'call'>,
  publish: (settings: GlobalSettings) => void
) {
  const execute = (superpipe({})('voice.setPart') as PipelineAPI)
    .input(['input'])
    .pipe(
      ({ setting }: Input) => gateway.call(voiceProviderPresetWrites, 'setPart', setting),
      'input',
      'outcome'
    )
    .pipe(
      (outcome: Outcome) =>
        'reason' in outcome
          ? { reason: { accepted: false as const, reason: outcome.reason } }
          : outcome,
      'outcome',
      'result:written'
    )
    .pipe(
      ({ settings }: { settings: GlobalSettings | null }, { setting }: Input): Result => {
        if (settings) publish(settings);
        return { accepted: true, setting, changed: settings !== null };
      },
      ['written', 'input'],
      'written'
    )
    .endAsync('written') as (input: Input) => Promise<Result>;
  return defineOperation({
    name: 'voice.setPart',
    description: neoToolDescription('voice.setPart'),
    inputSchema: z.object({ setting: Setting }),
    resultSchema: Result,
    policy: { safetyClass: 'mutate', roles: ['neo'] },
    execute,
  });
}
