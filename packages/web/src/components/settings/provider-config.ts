import type { CuratedModel } from '@hyperneo/shared/provider';
import type { EnrichedProvider } from './provider-status.ts';

export interface HarnessConfig {
  harness?: string;
  harnessSettings?: { executable?: string; model_provider?: string };
}

export function readProviderConfig(provider: EnrichedProvider): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(provider.configJson ?? '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function mergeProviderConfig(
  provider: EnrichedProvider,
  patch: Record<string, unknown>
): string {
  return JSON.stringify({ ...readProviderConfig(provider), ...patch });
}

export function readCuratedModels(provider: EnrichedProvider): CuratedModel[] | undefined {
  const { models } = readProviderConfig(provider);
  if (!Array.isArray(models)) return undefined;
  if (models.length === 0) return [];
  const valid = models.flatMap((model) => {
    if (!model || typeof model !== 'object') return [];
    const { id, name } = model as { id?: unknown; name?: unknown };
    if (typeof id !== 'string') return [];
    return [{ id, ...(typeof name === 'string' ? { name } : {}) }];
  });
  return valid.length > 0 ? valid : undefined;
}
