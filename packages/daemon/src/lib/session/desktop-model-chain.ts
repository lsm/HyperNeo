import type {
  CustomEndpointConfig,
  FallbackModelEntry,
  ModelInfo,
  ProviderCapabilities,
  ProviderRecord,
} from '@hyperneo/shared';
import { normalizeThinkingLevel } from '@hyperneo/shared';
import { resolveCustomEndpointType } from '@hyperneo/shared/types/custom-endpoint';
import superpipe, { type PipelineAPI } from 'superpipe';
import { entryKey } from '../agent/fallback-recovery.ts';
import { engineForProvider } from '../agent/session-engine.ts';
import { Logger } from '../logger.ts';
import { getProviderService } from '../provider-service.ts';
import { getProviderRegistry } from '../providers/registry.ts';
import {
  customProviderIdFor,
  isCustomEndpointProviderId,
  resolveModelCapabilities,
} from '../providers/custom-endpoint-provider.ts';
import { pickCatalogModel } from './new-session-model.ts';
import { desktopThinkingLevelRefusal } from './desktop-thinking-level.ts';

const log = new Logger('desktop-model-list');

export class DesktopModelsExhaustedError extends Error {}

export interface DesktopProviderFacts {
  capabilities: Pick<ProviderCapabilities, 'vision' | 'functionCalling'>;
  sdk: boolean;
  isAvailable(): Promise<boolean> | boolean;
  endpoint?: CustomEndpointConfig;
}

export interface DesktopModelSources {
  catalog(): Promise<ModelInfo[]> | ModelInfo[];
  provider(providerId: string): DesktopProviderFacts | null;
}

export function liveDesktopModelSources(
  record: (
    providerId: string
  ) => Pick<ProviderRecord, 'configJson' | 'customEndpointConfigJson'> | null
): DesktopModelSources {
  return {
    catalog: async () => (await import('../model-service.ts')).getAvailableModels('global'),
    provider: (providerId) => {
      const provider = getProviderRegistry().get(providerId);
      if (!provider) return null;
      let sdk = false;
      try {
        sdk = engineForProvider(providerId, () => record(providerId)) === 'sdk';
      } catch {}
      let endpoint: CustomEndpointConfig | undefined;
      if (isCustomEndpointProviderId(providerId))
        try {
          const json = record(providerId)?.customEndpointConfigJson;
          if (json) endpoint = JSON.parse(json) as CustomEndpointConfig;
        } catch {}
      return {
        capabilities: provider.capabilities,
        sdk,
        isAvailable: () => getProviderService().isProviderAvailable(providerId),
        ...(endpoint ? { endpoint } : {}),
      };
    },
  };
}

export function seesScreenshots(
  entry: FallbackModelEntry,
  endpoints: readonly CustomEndpointConfig[],
  provider: DesktopProviderFacts | null
): boolean {
  if (!provider?.sdk) return false;
  if (!isCustomEndpointProviderId(entry.provider))
    return provider.capabilities.vision && provider.capabilities.functionCalling;
  const endpoint =
    endpoints.find(({ id }) => customProviderIdFor(id) === entry.provider) ??
    (provider.endpoint && customProviderIdFor(provider.endpoint.id) === entry.provider
      ? provider.endpoint
      : undefined);
  const model = endpoint?.models.find(({ id }) => id === entry.model);
  if (!endpoint || !model) return false;
  const type = resolveCustomEndpointType(endpoint);
  const capabilities = resolveModelCapabilities(model, type);
  return type === 'anthropic-messages' && capabilities.vision && capabilities.toolUse;
}

export function desktopControlChain(
  entries: readonly FallbackModelEntry[],
  models: ModelInfo[],
  endpoints: readonly CustomEndpointConfig[],
  provider: (providerId: string) => DesktopProviderFacts | null
): FallbackModelEntry[] {
  const chain = new Map<string, FallbackModelEntry>();
  for (const entry of entries) {
    const found = pickCatalogModel(models, entry.model, entry.provider);
    if (!found) continue;
    const canonical = {
      provider: found.provider,
      model: found.id,
      ...(entry.thinkingLevel === undefined
        ? {}
        : { thinkingLevel: normalizeThinkingLevel(entry.thinkingLevel) }),
    };
    if (chain.has(entryKey(canonical))) continue;
    if (seesScreenshots(canonical, endpoints, provider(canonical.provider)))
      chain.set(entryKey(canonical), canonical);
  }
  return [...chain.values()];
}

async function canRun(
  entry: FallbackModelEntry,
  models: ModelInfo[],
  provider: DesktopProviderFacts | null
): Promise<boolean> {
  const listed = models.some(
    (model) =>
      model.provider === entry.provider && model.id === entry.model && model.available !== false
  );
  if (!listed || !provider) return false;
  try {
    return await provider.isAvailable();
  } catch {
    return false;
  }
}

export interface DesktopModelSelection {
  chain: FallbackModelEntry[];
  selected: FallbackModelEntry;
}

async function readCatalog(sources: DesktopModelSources): Promise<ModelInfo[]> {
  try {
    return await sources.catalog();
  } catch (error) {
    log.error('[desktop-model-list] Error getting models:', error);
    return [];
  }
}

function warnStoredDesktopThinkingLevels(entries: readonly FallbackModelEntry[]): void {
  for (const entry of entries) {
    const reason = desktopThinkingLevelRefusal(entry.thinkingLevel, entryKey(entry));
    if (reason) log.warn(reason, 'The worker uses Off for this saved level.');
  }
}

function buildChain(
  entries: readonly FallbackModelEntry[],
  endpoints: readonly CustomEndpointConfig[] | undefined,
  models: ModelInfo[],
  sources: DesktopModelSources
): FallbackModelEntry[] {
  return desktopControlChain(entries, models, endpoints ?? [], (id) => sources.provider(id));
}

async function firstRunnable(
  chain: FallbackModelEntry[],
  models: ModelInfo[],
  sources: DesktopModelSources
): Promise<DesktopModelSelection> {
  for (const entry of chain)
    if (await canRun(entry, models, sources.provider(entry.provider)))
      return { chain, selected: entry };
  throw new DesktopModelsExhaustedError(
    !models.length
      ? 'The model catalog is not loaded yet, so no model in the desktop-control model list can be checked. Try again shortly.'
      : chain.length
        ? 'No model in the desktop-control model list is available right now.'
        : 'No model in the desktop-control model list can see screenshots and use tools here.'
  );
}

export async function canSwitchToDesktopModel(
  entry: FallbackModelEntry,
  endpoints: readonly CustomEndpointConfig[] | undefined,
  sources: DesktopModelSources
): Promise<boolean> {
  warnStoredDesktopThinkingLevels([entry]);
  const models = await readCatalog(sources);
  const [eligible] = desktopControlChain([entry], models, endpoints ?? [], (id) =>
    sources.provider(id)
  );
  return (
    eligible?.provider === entry.provider &&
    eligible.model === entry.model &&
    (await canRun(entry, models, sources.provider(entry.provider)))
  );
}

export const selectDesktopControlModel = (
  superpipe({})('select-desktop-control-model') as PipelineAPI
)
  .input(['entries', 'endpoints', 'sources'])
  .pipe(warnStoredDesktopThinkingLevels, 'entries')
  .pipe(readCatalog, 'sources', 'models')
  .pipe(buildChain, ['entries', 'endpoints', 'models', 'sources'], 'chain')
  .pipe(firstRunnable, ['chain', 'models', 'sources'], 'selection')
  .endAsync('selection') as (
  entries: readonly FallbackModelEntry[],
  endpoints: readonly CustomEndpointConfig[] | undefined,
  sources: DesktopModelSources
) => Promise<DesktopModelSelection>;
