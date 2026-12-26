import type { ModelInfo } from '@hyperneo/shared';

const LARGE_WINDOW = { contextWindow: 1050000, backendContextWindow: 872000 };

const CODEX_MODELS = {
  'gpt-6.1-sol': {
    name: 'GPT-6.1 Sol',
    aliases: ['codex-6.1-sol'],
    ...LARGE_WINDOW,
  },
  'gpt-6-sol': {
    name: 'GPT-6 Sol',
    aliases: ['codex-6-sol'],
    ...LARGE_WINDOW,
  },
  'gpt-6-astra': {
    name: 'GPT-6 Astra',
    aliases: ['codex-6-astra'],
    ...LARGE_WINDOW,
  },
  'gpt-6-luna': {
    name: 'GPT-6 Luna',
    aliases: ['codex-6-luna'],
    ...LARGE_WINDOW,
  },
  'gpt-5.6-sol': {
    name: 'GPT-5.6 Sol',
    aliases: ['codex-latest', 'codex-5.6', 'codex-5.6-sol'],
    ...LARGE_WINDOW,
    tagline: 'Flagship reasoning/coding model with Ultra mode',
    releaseDate: '2026-07-09',
  },
  'gpt-5.6-terra': {
    name: 'GPT-5.6 Terra',
    aliases: ['codex-5.6-terra'],
    ...LARGE_WINDOW,
    tagline: 'Balanced GPT-5.5-level coding model',
    releaseDate: '2026-07-09',
  },
  'gpt-5.6-luna': {
    name: 'GPT-5.6 Luna',
    aliases: ['codex-mini', 'codex-5.6-luna'],
    ...LARGE_WINDOW,
    tagline: 'Fast and efficient for high-volume workloads',
    releaseDate: '2026-07-09',
  },
  'gpt-5.5': {
    name: 'GPT-5.5',
    aliases: ['codex-5.5'],
    contextWindow: 1050000,
    backendContextWindow: 272000,
    tagline: 'Frontier agentic coding model',
    releaseDate: '2026-04-01',
  },
  'gpt-5.3-codex': {
    name: 'GPT-5.3 Codex',
    aliases: ['codex'],
    contextWindow: 400000,
    backendContextWindow: 272000,
    tagline: 'Best for coding and complex reasoning',
    releaseDate: '2025-12-01',
  },
  'gpt-5.4': {
    name: 'GPT-5.4',
    aliases: ['codex-5.4'],
    contextWindow: 1050000,
    backendContextWindow: 272000,
    tagline: 'Frontier agentic coding model',
    releaseDate: '2026-01-01',
  },
  'gpt-5.4-mini': {
    name: 'GPT-5.4 Mini',
    aliases: ['codex-5.4-mini'],
    contextWindow: 400000,
    backendContextWindow: 128000,
    tagline: 'Fast and efficient for simpler tasks',
    releaseDate: '2026-01-01',
  },
} as const satisfies Record<
  string,
  {
    name: string;
    aliases: readonly [string, ...string[]];
    contextWindow: number;
    backendContextWindow: number;
    tagline?: string;
    releaseDate?: string;
  }
>;

export type CodexBridgeModelId = keyof typeof CODEX_MODELS;

const CODEX_MODEL_IDS = Object.keys(CODEX_MODELS) as CodexBridgeModelId[];

function byModelId<T>(value: (id: CodexBridgeModelId) => T): Record<CodexBridgeModelId, T> {
  return Object.fromEntries(CODEX_MODEL_IDS.map((id) => [id, value(id)])) as Record<
    CodexBridgeModelId,
    T
  >;
}

export const MODEL_CONTEXT_WINDOWS: Readonly<Record<CodexBridgeModelId, number>> = byModelId(
  (id) => CODEX_MODELS[id].contextWindow
);

const CODEX_MODEL_ALIASES: Record<string, CodexBridgeModelId> = Object.fromEntries(
  CODEX_MODEL_IDS.flatMap((id) => CODEX_MODELS[id].aliases.map((alias) => [alias, id]))
);

export function resolveCodexBridgeModelId(modelId: string): CodexBridgeModelId | undefined {
  const aliased = CODEX_MODEL_ALIASES[modelId];
  const resolved = aliased ?? modelId;
  if (resolved in MODEL_CONTEXT_WINDOWS) {
    return resolved as CodexBridgeModelId;
  }
  return undefined;
}

export function getModelContextWindow(modelId: string): number | undefined {
  const resolved = resolveCodexBridgeModelId(modelId);
  return resolved ? MODEL_CONTEXT_WINDOWS[resolved] : undefined;
}

export function codexBackendContextWindow(modelId: string): number | undefined {
  const resolved = resolveCodexBridgeModelId(modelId);
  return resolved ? CODEX_MODELS[resolved].backendContextWindow : undefined;
}

export const CODEX_TO_SDK_MODEL: Record<CodexBridgeModelId, string> = byModelId((id) => id);

export function getCodexBridgeModelInfos(): ModelInfo[] {
  return CODEX_MODEL_IDS.map((id) => {
    const model: { name: string; tagline?: string; releaseDate?: string } = CODEX_MODELS[id];
    const [alias, ...providerAliases] = CODEX_MODELS[id].aliases;
    return {
      id,
      name: model.name,
      alias,
      sdkModelIds: [CODEX_TO_SDK_MODEL[id]],
      ...(providerAliases.length > 0 ? { providerAliases } : {}),
      family: 'gpt',
      provider: 'anthropic-codex',
      contextWindow: MODEL_CONTEXT_WINDOWS[id],
      preferContextWindowMetadata: true,
      description: model.tagline ? `${model.name} · ${model.tagline}` : model.name,
      releaseDate: model.releaseDate ?? '',
      available: true,
    };
  });
}
