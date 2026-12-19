import type { CuratedModel } from '@hyperneo/shared/provider';
import { listProviders, updateProvider } from '../../lib/api-helpers.ts';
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

const pendingWrites = new Map<string, Promise<void>>();

async function writeProviderConfig(id: string, patch: Record<string, unknown>): Promise<void> {
  const { providers } = await listProviders({ forSettings: true });
  const current = providers.find((provider) => provider.id === id);
  if (!current) throw new Error('This provider no longer exists.');
  await updateProvider(id, { configJson: mergeProviderConfig(current, patch) });
}

export function saveProviderConfig(id: string, patch: Record<string, unknown>): Promise<void> {
  const write = () => writeProviderConfig(id, patch);
  const saved = (pendingWrites.get(id) ?? Promise.resolve()).then(write, write);
  pendingWrites.set(id, saved);
  return saved;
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
