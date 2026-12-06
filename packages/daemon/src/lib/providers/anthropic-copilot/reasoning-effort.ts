import { parseThinking, toNative } from '@hyperneo/shared/thinking';
import type { CopilotClient, SessionConfig } from '@github/copilot-sdk';

export type ReasoningEffort = NonNullable<SessionConfig['reasoningEffort']>;

const SUPPORT_TTL_MS = 10 * 60_000;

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
  let cached: { at: number; efforts: Promise<Map<string, ReasoningEffort[]>> } | undefined;
  return async (model: string): Promise<readonly ReasoningEffort[] | undefined> => {
    if (!cached || now() - cached.at > SUPPORT_TTL_MS) {
      const efforts = client
        .listModels()
        .then(
          (models) =>
            new Map(
              models.map((model) => [
                model.id,
                model.capabilities?.supports?.reasoningEffort
                  ? (model.supportedReasoningEfforts ?? [])
                  : [],
              ])
            )
        );
      cached = { at: now(), efforts };
      efforts.catch(() => {
        if (cached?.efforts === efforts) cached = undefined;
      });
    }
    return (await cached.efforts.catch(() => new Map<string, ReasoningEffort[]>())).get(model);
  };
}
