import type { Provider, ProviderContext } from '@hyperneo/shared/provider';
import type { Session, ProviderId } from '@hyperneo/shared';
import { resolveQueryProvider, type ProviderRegistry } from './registry.js';
import { providerSessionConfigForSession } from './session-config.js';

class ContextImpl implements ProviderContext {
  readonly sessionConfig;

  constructor(
    readonly provider: Provider,
    readonly sdkConfig: ProviderContext['sdkConfig'],
    readonly modelId: string,
    sessionConfig?: Record<string, unknown>
  ) {
    this.sessionConfig = sessionConfig;
  }

  getSdkModelId(): string {
    const providerModel = this.sdkConfig.envVars.ANTHROPIC_MODEL;
    if (providerModel) {
      return providerModel;
    }
    if (this.provider.translateModelIdForSdk) {
      return this.provider.translateModelIdForSdk(this.modelId);
    }
    return this.modelId;
  }
}

export class ProviderContextManager {
  constructor(private readonly registry: ProviderRegistry) {}

  async ensureContextReady(session: Session): Promise<void> {
    const provider = this.resolveProvider(session);
    const modelId = session.config.model || 'default';
    try {
      await provider.ensureBridgeStarted?.(modelId, providerSessionConfigForSession(session));
    } catch {}
  }

  createContext(session: Session): ProviderContext {
    const provider = this.resolveProvider(session);
    const modelId = session.config.model || 'default';

    const sessionConfig = providerSessionConfigForSession(session);
    const sdkConfig = provider.buildSdkConfig(modelId, sessionConfig);

    return new ContextImpl(provider, sdkConfig, modelId, sessionConfig);
  }

  private resolveProvider(session: Session): Provider {
    const providerId = session.config.provider;

    if (providerId) {
      const provider = this.registry.get(providerId);
      if (!provider) {
        throw new Error(
          `Provider '${providerId}' (requested by session '${session.id}') is not registered.`
        );
      }
      return provider;
    }

    const inferred = resolveQueryProvider(
      this.registry,
      session.config.model || 'default',
      undefined
    );
    if (inferred) {
      return inferred;
    }

    throw new Error(
      `Session '${session.id}' has no provider stored and the Anthropic provider is not registered.`
    );
  }

  getProvider(providerId: ProviderId): Provider | undefined {
    return this.registry.get(providerId);
  }

  async getAvailableProviders(): Promise<Provider[]> {
    return this.registry.getAvailable();
  }
}
