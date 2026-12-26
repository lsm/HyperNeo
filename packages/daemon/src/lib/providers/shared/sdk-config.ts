import type { ProviderSdkConfig } from '@hyperneo/shared/provider';
import { PROVIDER_REQUEST_TIMEOUT_MS } from './request-timeout.js';

export function anthropicSdkConfig(envVars: Record<string, string>): ProviderSdkConfig {
  return { envVars, isAnthropicCompatible: true, apiVersion: 'v1' };
}

export function singleModelEnv(model: string, contextWindow?: number): Record<string, string> {
  return {
    API_TIMEOUT_MS: PROVIDER_REQUEST_TIMEOUT_MS,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    ...(contextWindow !== undefined
      ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(contextWindow) }
      : {}),
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
  };
}
