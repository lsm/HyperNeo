import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { GlobalSettings } from '@hyperneo/shared';
import { neoToolDescription } from '@hyperneo/prompts';
import { defineOperation } from '../operations/registry.ts';
import type { DbGateway } from '../../storage/db-gateway/db-gateway.ts';
import { voiceProviderPresetWrites } from '../../storage/repositories/global-settings-writes.ts';

const Result = z.union([
  z.object({
    accepted: z.literal(true),
    provider: z.enum(['openai', 'deepgram']),
    changed: z.boolean(),
  }),
  z.object({
    accepted: z.literal(false),
    reason: z.enum([
      'provider_not_chosen',
      'legacy_key_host_changed',
      'settings_changed_since_answer',
    ]),
  }),
]);
type Result = z.infer<typeof Result>;
type Applied = { provider: 'openai' | 'deepgram'; settings: GlobalSettings | null };

export function createVoicePresetOperation(
  gateway: Pick<DbGateway, 'call'>,
  publish: (settings: GlobalSettings) => void
) {
  const execute = (superpipe({})('voice.applyProviderPreset') as PipelineAPI)
    .pipe(
      async () => {
        const outcome = await gateway.call(voiceProviderPresetWrites, 'applyProviderPreset');
        return 'reason' in outcome
          ? { reason: { accepted: false as const, reason: outcome.reason } }
          : outcome;
      },
      undefined,
      'result:applied'
    )
    .pipe(
      ({ provider, settings }: Applied): Result => {
        if (settings) publish(settings);
        return { accepted: true, provider, changed: settings !== null };
      },
      'applied',
      'applied'
    )
    .endAsync('applied') as () => Promise<Result>;
  return defineOperation({
    name: 'voice.applyProviderPreset',
    description: neoToolDescription('voice.applyProviderPreset'),
    inputSchema: z.object({}),
    resultSchema: Result,
    policy: { safetyClass: 'mutate', roles: ['neo'] },
    execute,
  });
}
