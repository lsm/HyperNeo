export type ModelFamily = 'opus' | 'sonnet' | 'haiku' | 'glm' | string;

export interface ModelInfo {
  tier?: 'cheap' | 'standard' | 'strong';
  id: string;
  name: string;
  alias: string;
  sdkModelIds?: string[];
  providerAliases?: string[];
  providerAliasPrefixes?: string[];
  family: ModelFamily;
  provider: string;
  contextWindow: number;
  preferContextWindowMetadata?: boolean;
  autoCompactPercent?: number;
  description: string;
  releaseDate: string;
  available: boolean;
  desktopControlEligible?: boolean;
  thinkingModes?: 'off' | 'on' | 'granular';
  codexReasoning?: { levels: string[]; defaultLevel: string };
  effortLevels?: Array<'low' | 'medium' | 'high' | 'xhigh' | 'max'>;
}

export const NEO_COMPACTION_DEFAULTS = { turnEndTokens: 150_000, hardLimitTokens: 250_000 };
export const NEO_COMPACTION_BOUNDS = {
  turnEndTokens: { min: 50_000, max: 2_000_000 },
  hardLimitTokens: { min: 100_000, max: 2_000_000 },
};

export function autoCompactReserveTokens(providerId?: string): number {
  return providerId === 'kimi' ? 45_000 : 33_000;
}

export function reserveBasedThreshold(contextWindow: number, providerId?: string): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 0;
  return Math.max(1, contextWindow - autoCompactReserveTokens(providerId));
}

const TURN_END_NATIVE_SHARE = 0.9;

const positiveTokens = (value: number) => Number.isSafeInteger(value) && value > 0;

export function resolveCompactionLimits(
  limits: { turnEndTokens: number; hardLimitTokens: number },
  contextWindow: number | undefined,
  providerId?: string
):
  | { ok: true; value: { turnEndTokens: number; hardLimitTokens: number } }
  | { ok: false; reason: 'invalid_compaction_limits' } {
  if (
    !positiveTokens(limits.turnEndTokens) ||
    !positiveTokens(limits.hardLimitTokens) ||
    limits.turnEndTokens >= limits.hardLimitTokens
  )
    return { ok: false, reason: 'invalid_compaction_limits' };
  if (contextWindow === undefined || !positiveTokens(contextWindow))
    return { ok: true, value: limits };
  const nativeTokens = reserveBasedThreshold(contextWindow, providerId);
  return {
    ok: true,
    value: {
      turnEndTokens: Math.min(
        limits.turnEndTokens,
        Math.floor(nativeTokens * TURN_END_NATIVE_SHARE)
      ),
      hardLimitTokens: Math.min(limits.hardLimitTokens, nativeTokens),
    },
  };
}

export const AUTO_COMPACT_PERCENT_DEFAULT = 90;
export const AUTO_COMPACT_PERCENT_MIN = 10;
export const AUTO_COMPACT_PERCENT_MAX = 100;

export function resolveAutoCompactPercent(raw?: number | null): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return AUTO_COMPACT_PERCENT_DEFAULT;
  return Math.min(AUTO_COMPACT_PERCENT_MAX, Math.max(AUTO_COMPACT_PERCENT_MIN, Math.floor(raw)));
}

function baseModelId(id: string): string {
  return id.replace(/(\[1m\])+$/i, '');
}

export function findSameModel<T extends Pick<ModelInfo, 'id' | 'alias' | 'provider'>>(
  models: readonly T[],
  entry: { model: string; provider: string }
): T | undefined {
  const candidates = models.filter((model) => model.provider === entry.provider);
  const wanted = baseModelId(entry.model);
  return (
    candidates.find((model) => model.id === entry.model) ??
    candidates.find((model) =>
      [model.id, model.alias].some((name) => name && baseModelId(name) === wanted)
    )
  );
}

export interface CurrentModelInfo {
  id: string;
  info: ModelInfo | null;
}
