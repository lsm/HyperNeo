import type { SDKControlGetContextUsageResponse } from '@hyperneo/shared/sdk';
import superpipe, { type PipelineAPI } from 'superpipe';

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function contextUsage(state: unknown): SDKControlGetContextUsageResponse | undefined {
  const value = (state ?? {}) as { current_model_id?: unknown; context_usage?: unknown };
  const sample = (value.context_usage ?? {}) as Record<string, unknown>;
  const used = count(sample.used_tokens);
  const window = count(sample.window_tokens);
  if (used === undefined || !window) return undefined;
  return {
    categories: [
      { name: 'Messages', tokens: used, color: '', kind: 'used' },
      { name: 'Free space', tokens: Math.max(0, window - used), color: '', kind: 'free' },
    ],
    totalTokens: used,
    maxTokens: window,
    rawMaxTokens: window,
    percentage: (used / window) * 100,
    gridRows: [],
    model: typeof value.current_model_id === 'string' ? value.current_model_id : '',
    memoryFiles: [],
    mcpTools: [],
    agents: [],
    isAutoCompactEnabled: false,
    apiUsage: null,
  };
}

export const oxapContextUsage = (superpipe({})('oap.context.usage') as PipelineAPI)
  .input(['state'])
  .pipe(contextUsage, ['state'], 'usage')
  .end('usage') as typeof contextUsage;
