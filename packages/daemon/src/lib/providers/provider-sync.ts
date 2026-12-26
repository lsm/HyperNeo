import type { ProviderRecord, CustomEndpointConfig } from '@hyperneo/shared';
import type { CuratedModel, ProviderCredentials } from '@hyperneo/shared/provider';
import { getProviderRegistry } from './registry.js';
import {
  initializeProviders,
  registerBuiltInProvider,
  syncCustomEndpointProvider,
} from './factory.js';
import { bumpProviderCatalogEpoch } from '../model-service.js';
import { customProviderIdFor } from './custom-endpoint-provider.js';
import { Logger } from '../logger.js';
import type { ProviderCredentialManager } from '../credentials/provider-credential-manager.js';
import { resolveKimiRegion } from './kimi-provider.js';
import { AnthropicProvider } from './anthropic-provider.ts';

const logger = new Logger('providers:sync');

function curatedModels(models: unknown): CuratedModel[] | undefined {
  if (!Array.isArray(models)) return undefined;
  const valid = models
    .filter(
      (model: unknown): model is CuratedModel =>
        !!model && typeof model === 'object' && typeof (model as CuratedModel).id === 'string'
    )
    .map((model) => ({
      id: model.id,
      name: typeof model.name === 'string' ? model.name : undefined,
    }));
  return models.length === 0 || valid.length > 0 ? valid : undefined;
}

export function kimiRegion(configJson: string | undefined): string | undefined {
  try {
    const region: unknown = configJson ? JSON.parse(configJson).region : undefined;
    return typeof region === 'string' ? region : undefined;
  } catch {
    return undefined;
  }
}

export function parseProviderConfig(configJson: string | undefined): {
  models?: CuratedModel[];
  useExtraCredits?: boolean;
} {
  if (!configJson) return {};
  try {
    const parsed = JSON.parse(configJson) as { models?: unknown; useExtraCredits?: unknown };
    return {
      models: curatedModels(parsed.models),
      ...(parsed.useExtraCredits === true ? { useExtraCredits: true } : {}),
    };
  } catch {
    return {};
  }
}

export async function syncProviderToRegistry(
  record: ProviderRecord,
  credentials?: ProviderCredentials | null,
  isStartupSync = false,
  credentialManager?: ProviderCredentialManager
): Promise<void> {
  const registry = getProviderRegistry();
  bumpProviderCatalogEpoch(record.providerId);

  if (record.kind === 'built_in') {
    await registerBuiltInProvider(registry, record.providerId);
    const provider = registry.get(record.providerId);
    if (
      provider instanceof AnthropicProvider &&
      (record.authType === 'oauth' || (await credentialManager?.hasAnthropicSettingsLogin()))
    ) {
      provider.requireOwnLogin();
    }
    if (provider && provider.id === 'kimi' && 'setDefaultRegion' in provider) {
      const region = resolveKimiRegion(kimiRegion(record.configJson));
      (provider as { setDefaultRegion: (r: 'china' | 'global') => void }).setDefaultRegion(region);
      logger.info(`Kimi provider region set to '${region}'`);
    }
    const { models, useExtraCredits = false } = parseProviderConfig(record.configJson);
    provider?.setCuratedModels?.(models);
    provider?.setUseExtraCredits?.(useExtraCredits);
    registry.setCuratedModels(record.providerId, models);
    if (models !== undefined) {
      logger.info(
        `Applied model curation to ${record.providerId}: ${models.length} visible model(s)`
      );
    }
    if (provider?.setCredentials && credentials) {
      if (isStartupSync && provider.logout && provider.getCredentials) {
        const own = await provider.getCredentials();
        if (!own) {
          logger.info(`Skipping stale stored credentials for ${record.providerId}`);
          bumpProviderCatalogEpoch(record.providerId);
          return;
        }
      }
      await provider.setCredentials(credentials);
      logger.info(`Applied credentials to built-in provider ${record.providerId}`);
    }
    bumpProviderCatalogEpoch(record.providerId);
    return;
  }

  if (record.kind === 'custom_endpoint') {
    if (!record.customEndpointConfigJson) {
      logger.warn(`Custom endpoint provider ${record.providerId} has no config; skipping`);
      return;
    }

    let config: CustomEndpointConfig;
    try {
      config = JSON.parse(record.customEndpointConfigJson) as CustomEndpointConfig;
    } catch (err) {
      logger.warn(`Failed to parse custom endpoint config for ${record.providerId}:`, err);
      return;
    }

    if (record.baseUrl) {
      config = { ...config, baseUrl: record.baseUrl };
    }

    const providerId = customProviderIdFor(config.id);

    try {
      await syncCustomEndpointProvider(registry, config);
      registry
        .get(providerId)
        ?.setUseExtraCredits?.(parseProviderConfig(record.configJson).useExtraCredits === true);
      logger.info(`Registered custom endpoint provider ${providerId}`);
    } catch (err) {
      logger.warn(`Failed to register custom endpoint provider ${providerId}:`, err);
    }
    bumpProviderCatalogEpoch(providerId);
  }
}

export async function syncAllProviders(
  listEnabled: () => ProviderRecord[],
  credentialManager: ProviderCredentialManager
): Promise<void> {
  initializeProviders();

  const records = listEnabled();
  for (const record of records) {
    try {
      const credentials =
        record.providerId === 'anthropic'
          ? null
          : await credentialManager.getCredentials(record.providerId);
      await syncProviderToRegistry(record, credentials, true, credentialManager);
    } catch (err) {
      logger.warn(`Failed to sync provider ${record.providerId}:`, err);
    }
  }
}

export async function removeProviderFromRegistry(
  providerId: string,
  options: { preserveCredentials?: boolean } = {}
): Promise<void> {
  const registry = getProviderRegistry();
  const provider = registry.get(providerId);
  if (!provider) return;

  bumpProviderCatalogEpoch(providerId);

  if (provider.logout && !options.preserveCredentials) {
    try {
      await provider.logout();
    } catch (err) {
      logger.warn(`Failed to log out provider ${providerId}:`, err);
    }
  }

  if (provider.shutdown) {
    try {
      await provider.shutdown();
    } catch (err) {
      logger.warn(`Failed to shut down provider ${providerId}:`, err);
    }
  }

  registry.unregister(providerId);
  bumpProviderCatalogEpoch(providerId);
  logger.info(`Unregistered provider ${providerId}`);
}
