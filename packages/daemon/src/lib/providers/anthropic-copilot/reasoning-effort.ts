import { parseThinking, toNative } from '@hyperneo/shared/thinking';
import type { CopilotClient, SessionConfig } from '@github/copilot-sdk';
import { cachedModelList } from './model-list.js';

export type ReasoningEffort = NonNullable<SessionConfig['reasoningEffort']>;

export function reasoningEffortForLevel(
  level: string | undefined,
  supported: readonly ReasoningEffort[] | undefined
): ReasoningEffort | undefined {
  const thinking = parseThinking(level);
  return (
    thinking &&
    (toNative(thinking, {
      provider: 'anthropic-copilot',
      publishedEfforts: supported,
    }) as ReasoningEffort | undefined)
  );
}

export function createReasoningSupport(client: CopilotClient, now: () => number = Date.now) {
  const models = cachedModelList(client, now);
  return async (model: string): Promise<readonly ReasoningEffort[] | undefined> => {
    const info = (await models().catch(() => undefined))?.get(model);
    if (!info) return undefined;
    return info.capabilities?.supports?.reasoningEffort
      ? (info.supportedReasoningEfforts ?? [])
      : [];
  };
}
