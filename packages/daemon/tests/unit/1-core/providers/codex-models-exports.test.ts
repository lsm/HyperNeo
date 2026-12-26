import { describe, expect, it } from 'bun:test';
import {
  CODEX_TO_SDK_MODEL,
  codexBackendContextWindow,
  getCodexBridgeModelInfos,
  getModelContextWindow,
  MODEL_CONTEXT_WINDOWS,
  resolveCodexBridgeModelId,
} from '../../../../src/lib/providers/codex-models';

const MODELS = [
  ['gpt-6.1-sol', 'GPT-6.1 Sol', 'codex-6.1-sol', undefined, 1050000, 872000, 'GPT-6.1 Sol', ''],
  ['gpt-6-sol', 'GPT-6 Sol', 'codex-6-sol', undefined, 1050000, 872000, 'GPT-6 Sol', ''],
  ['gpt-6-astra', 'GPT-6 Astra', 'codex-6-astra', undefined, 1050000, 872000, 'GPT-6 Astra', ''],
  ['gpt-6-luna', 'GPT-6 Luna', 'codex-6-luna', undefined, 1050000, 872000, 'GPT-6 Luna', ''],
  [
    'gpt-5.6-sol',
    'GPT-5.6 Sol',
    'codex-latest',
    ['codex-5.6', 'codex-5.6-sol'],
    1050000,
    872000,
    'GPT-5.6 Sol · Flagship reasoning/coding model with Ultra mode',
    '2026-07-09',
  ],
  [
    'gpt-5.6-terra',
    'GPT-5.6 Terra',
    'codex-5.6-terra',
    undefined,
    1050000,
    872000,
    'GPT-5.6 Terra · Balanced GPT-5.5-level coding model',
    '2026-07-09',
  ],
  [
    'gpt-5.6-luna',
    'GPT-5.6 Luna',
    'codex-mini',
    ['codex-5.6-luna'],
    1050000,
    872000,
    'GPT-5.6 Luna · Fast and efficient for high-volume workloads',
    '2026-07-09',
  ],
  [
    'gpt-5.5',
    'GPT-5.5',
    'codex-5.5',
    undefined,
    1050000,
    272000,
    'GPT-5.5 · Frontier agentic coding model',
    '2026-04-01',
  ],
  [
    'gpt-5.3-codex',
    'GPT-5.3 Codex',
    'codex',
    undefined,
    400000,
    272000,
    'GPT-5.3 Codex · Best for coding and complex reasoning',
    '2025-12-01',
  ],
  [
    'gpt-5.4',
    'GPT-5.4',
    'codex-5.4',
    undefined,
    1050000,
    272000,
    'GPT-5.4 · Frontier agentic coding model',
    '2026-01-01',
  ],
  [
    'gpt-5.4-mini',
    'GPT-5.4 Mini',
    'codex-5.4-mini',
    undefined,
    400000,
    128000,
    'GPT-5.4 Mini · Fast and efficient for simpler tasks',
    '2026-01-01',
  ],
] as const;

describe('codex model exports', () => {
  it('keeps model infos, values and order', () => {
    expect(getCodexBridgeModelInfos()).toStrictEqual(
      MODELS.map(([id, name, alias, providerAliases, window, , description, releaseDate]) => ({
        id,
        name,
        alias,
        sdkModelIds: [id],
        ...(providerAliases ? { providerAliases: [...providerAliases] } : {}),
        family: 'gpt',
        provider: 'anthropic-codex',
        contextWindow: window,
        preferContextWindowMetadata: true,
        description,
        releaseDate,
        available: true,
      }))
    );
  });

  it('keeps the window and SDK maps in order', () => {
    expect(Object.entries(MODEL_CONTEXT_WINDOWS)).toEqual(MODELS.map((m) => [m[0], m[4]]));
    expect(Object.entries(CODEX_TO_SDK_MODEL)).toEqual(MODELS.map((m) => [m[0], m[0]]));
  });

  it('resolves every id and alias to the same windows', () => {
    for (const [id, , alias, providerAliases, window, backendWindow] of MODELS) {
      for (const key of [id, alias, ...(providerAliases ?? [])]) {
        expect(resolveCodexBridgeModelId(key)).toBe(id);
        expect(getModelContextWindow(key)).toBe(window);
        expect(codexBackendContextWindow(key)).toBe(backendWindow);
      }
    }
    expect(resolveCodexBridgeModelId('nope')).toBeUndefined();
    expect(codexBackendContextWindow('nope')).toBeUndefined();
  });
});
