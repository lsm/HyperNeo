import type { CopilotClient, ModelInfo } from '@github/copilot-sdk';

const MODEL_TTL_MS = 10 * 60_000;

export function cachedModelList(client: CopilotClient, now: () => number) {
  let cached: { at: number; models: Promise<Map<string, ModelInfo>> } | undefined;
  return () => {
    if (!cached || now() - cached.at > MODEL_TTL_MS) {
      const pending = client.listModels().then((list) => new Map(list.map((m) => [m.id, m])));
      cached = { at: now(), models: pending };
      pending.catch(() => {
        if (cached?.models === pending) cached = undefined;
      });
    }
    return cached.models;
  };
}
