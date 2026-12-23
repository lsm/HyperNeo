import { parseThinking, thinkingRank } from '@hyperneo/shared/thinking';
import { neoToolDescription } from '@hyperneo/prompts';
import type { ModelInfo } from '@hyperneo/shared';
import type { NeoModelPreference } from '@hyperneo/shared/types/settings';
import type { ModelLimit } from '@hyperneo/shared';
import { findSameModel, NEO_COMPACTION_BOUNDS, readThinkingLevel } from '@hyperneo/shared';
import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { getAvailableModels } from '../model-service.ts';
import { requireLocalUser } from '../operations/caller.ts';
import { defineOperation, type OperationCaller } from '../operations/registry.ts';
import { resolveCompactionPolicy } from './session-policy.ts';
import type { NeoService } from './service.ts';

type Rejection = { ok: false; reason: string };
type Gate<T> = { value: T } | { reason: Rejection };
type RuntimeConfig = { model?: string; provider?: string; thinkingLevel?: string };

export const ModelPreference = z.object({
  model: z.string().trim().min(1).max(200),
  provider: z.string().trim().min(1).max(80),
  thinkingLevel: z.string().trim().min(1).max(40),
});
const tokenLimit = ({ min, max }: { min: number; max: number }) =>
  z.number().int().min(min).max(max).optional();
export const NeoCompactionSchema = z
  .object({
    turnEndTokens: tokenLimit(NEO_COMPACTION_BOUNDS.turnEndTokens),
    hardLimitTokens: tokenLimit(NEO_COMPACTION_BOUNDS.hardLimitTokens),
  })
  .strict();
const ModelEntry = ModelPreference.extend({ compaction: NeoCompactionSchema.optional() });
const PreferenceInput = ModelEntry.extend({
  fallbacks: z.array(ModelEntry).max(10).optional(),
});
const LiveSwitch = z.enum(['now', 'next-turn', 'not-running', 'deferred', 'failed']);
export type NeoLiveSwitch = z.infer<typeof LiveSwitch>;
const PreferenceResult = z.union([
  z.object({ ok: z.literal(false), reason: z.string() }),
  z.object({
    ok: z.literal(true),
    preferences: PreferenceInput,
    liveSwitch: LiveSwitch,
  }),
]);

export function requireNeoPreferenceModel(
  input: z.infer<typeof PreferenceInput>,
  catalog: { models: readonly ModelInfo[]; saved?: NeoModelPreference }
): Gate<NeoModelPreference> {
  const entries = [];
  const { saved } = catalog;
  for (const [index, entry] of [input, ...(input.fallbacks ?? [])].entries()) {
    const model = findSameModel(catalog.models, entry);
    const kept = saved && (index === 0 ? [saved] : [saved, ...(saved.fallbacks ?? [])]);
    if (
      !model &&
      !kept?.some((item) => item.model === entry.model && item.provider === entry.provider)
    )
      return {
        reason: {
          ok: false,
          reason: `invalid_model: ${entry.provider}/${entry.model} is not available.`,
        },
      };
    const thinkingLevel = parseThinking(entry.thinkingLevel);
    if (thinkingLevel === undefined)
      return { reason: { ok: false, reason: `unsupported_thinking: ${entry.thinkingLevel}` } };
    if (!resolveCompactionPolicy('neo', undefined, entry.compaction).ok)
      return {
        reason: {
          ok: false,
          reason: 'invalid_compaction: the turn-end limit must be below the hard limit.',
        },
      };
    entries.push({
      model: model?.alias === entry.model ? model.id : entry.model,
      provider: entry.provider,
      thinkingLevel,
      ...(entry.compaction && { compaction: entry.compaction }),
    });
  }
  return {
    value: {
      ...entries[0],
      ...(input.fallbacks === undefined ? {} : { fallbacks: entries.slice(1) }),
    },
  };
}

export function preferenceFromSession(
  session: {
    config: RuntimeConfig;
    metadata: {
      pendingModelSwitch?: { model: string; provider: string; thinkingLevel?: string } | null;
      modelLimits?: Readonly<Record<string, unknown>>;
    };
  },
  saved: NeoModelPreference | undefined,
  pick?: { model: string; provider: string }
): z.infer<typeof PreferenceInput> | null {
  const pending = session.metadata.pendingModelSwitch;
  const limited = saved && session.metadata.modelLimits?.[`${saved.provider}/${saved.model}`];
  const target = pick ?? pending ?? (limited ? saved : session.config);
  if (!target.model || !target.provider) return null;
  const at = { model: target.model, provider: target.provider };
  return {
    ...at,
    thinkingLevel: parseThinking(pending?.thinkingLevel ?? session.config.thinkingLevel) ?? 'off',
  };
}

export function effectiveNeoPreference(
  saved: NeoModelPreference | undefined,
  root: RuntimeConfig | null,
  defaultThinking?: string
): (NeoModelPreference & { saved: boolean }) | null {
  if (saved)
    return { ...saved, thinkingLevel: readThinkingLevel(saved.thinkingLevel), saved: true };
  if (!root?.model || !root.provider) return null;
  return {
    model: root.model,
    provider: root.provider,
    thinkingLevel: readThinkingLevel(root.thinkingLevel ?? defaultThinking),
    saved: false,
  };
}

export function planNeoAlignment(
  config: RuntimeConfig,
  preference: NeoModelPreference
): { model: boolean; thinking: boolean } | null {
  const model = config.model !== preference.model || config.provider !== preference.provider;
  const thinking = thinkingRank(config.thinkingLevel) !== thinkingRank(preference.thinkingLevel);
  return model || thinking ? { model, thinking } : null;
}

export const isNeoPreferenceLimited = (superpipe({})('neo.preferences.limit') as PipelineAPI)
  .input(['preference', 'modelLimits', 'now'])
  .pipe(
    (
      preference: NeoModelPreference,
      modelLimits: Readonly<Record<string, ModelLimit>> | undefined
    ) => modelLimits?.[`${preference.provider}/${preference.model}`]?.until ?? 0,
    ['preference', 'modelLimits'],
    'until'
  )
  .pipe((until: number, now: number) => until > now, ['until', 'now'], 'limited')
  .end('limited') as (
  preference: NeoModelPreference,
  modelLimits: Readonly<Record<string, ModelLimit>> | undefined,
  now: number
) => boolean;

export function planPreferredReturn(
  config: RuntimeConfig,
  preference: NeoModelPreference,
  modelLimits: Readonly<Record<string, ModelLimit>>,
  now: number,
  pendingSwitch = false
): 'return' | 'forget' | null {
  const key = `${preference.provider}/${preference.model}`;
  const limit = modelLimits[key];
  if (!limit) return null;
  if (pendingSwitch) return 'forget';
  if (limit.until > now) return null;
  const current = `${config.provider}/${config.model}`;
  const seen = new Set([key]);
  let at = limit.fallback;
  while (at !== current) {
    const next = modelLimits[at];
    if (!next || seen.has(at)) return 'forget';
    seen.add(at);
    at = next.fallback;
  }
  return planNeoAlignment(config, preference)?.model ? 'return' : 'forget';
}

export function createNeoPreferenceOperation(service: NeoService) {
  const set = (superpipe({})('neo.preferences.set') as PipelineAPI)
    .input(['input', 'caller'])
    .pipe(requireLocalUser, 'caller', 'result:admission')
    .pipe(
      () => ({
        models: getAvailableModels('global'),
        saved: service.db.getGlobalSettings().neo?.preferences,
      }),
      'admission',
      'catalog'
    )
    .pipe(requireNeoPreferenceModel, ['input', 'catalog'], 'result:admission')
    .pipe(
      async (input: NeoModelPreference) => {
        const saved = await service.saveModelPreference(input);
        return { ok: true as const, ...saved };
      },
      'admission',
      'admission'
    )
    .endAsync('admission') as (
    input: z.infer<typeof PreferenceInput>,
    caller: OperationCaller
  ) => Promise<z.infer<typeof PreferenceResult>>;
  return defineOperation({
    name: 'neo.preferences.set',
    description: neoToolDescription('neo.preferences.set'),
    inputSchema: PreferenceInput,
    resultSchema: PreferenceResult,
    policy: { safetyClass: 'human_only' },
    execute: set,
  });
}
