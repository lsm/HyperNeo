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
