import { parseThinking, thinkingBudget } from '@hyperneo/shared/thinking';
import type { AnthropicRequest } from '../provider-anthropic-compat/translator.js';

export function sessionThinkingForLevel(level: string | undefined): AnthropicRequest['thinking'] {
  if (level === undefined) return undefined;
  const tokens = thinkingBudget(parseThinking(level) ?? 'off');
  return tokens === undefined ? { type: 'disabled' } : { type: 'enabled', budget_tokens: tokens };
}
