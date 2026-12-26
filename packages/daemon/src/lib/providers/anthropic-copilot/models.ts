import type { ModelInfo } from '@hyperneo/shared';
import { staticModels } from '../static-models.ts';

export const COPILOT_ANTHROPIC_MODELS: ModelInfo[] = staticModels(
  { family: 'gpt', provider: 'anthropic-copilot', contextWindow: 272000 },
  [
    {
      id: 'claude-opus-4.6',
      name: 'Claude Opus 4.6 (Copilot)',
      alias: 'copilot-anthropic-opus',
      family: 'opus',
      contextWindow: 200000,
      description: 'Claude Opus 4.6 via GitHub Copilot · Native Claude Agent SDK',
      releaseDate: '2025-11-01',
    },
    {
      id: 'claude-sonnet-4.6',
      name: 'Claude Sonnet 4.6 (Copilot)',
      alias: 'copilot-anthropic-sonnet',
      family: 'sonnet',
      contextWindow: 200000,
      description: 'Claude Sonnet 4.6 via GitHub Copilot · Native Claude Agent SDK',
      releaseDate: '2025-11-01',
    },
    {
      id: 'gpt-5.3-codex',
      name: 'GPT-5.3 Codex (Copilot)',
      alias: 'copilot-anthropic-codex',
      description: 'GPT-5.3 Codex via GitHub Copilot · Best for coding',
      releaseDate: '2025-12-01',
    },
    {
      id: 'gpt-5.4',
      name: 'GPT-5.4 (Copilot)',
      alias: 'copilot-anthropic-gpt-5.4',
      description: 'GPT-5.4 via GitHub Copilot',
      releaseDate: '2026-01-01',
    },
    {
      id: 'gpt-5.5',
      name: 'GPT-5.5 (Copilot)',
      alias: 'copilot-anthropic-gpt-5.5',
      description: 'GPT-5.5 via GitHub Copilot',
      releaseDate: '2026-04-01',
    },
    {
      id: 'gemini-3.1-pro-preview',
      name: 'Gemini 3.1 Pro (Copilot)',
      alias: 'copilot-anthropic-gemini',
      family: 'gemini',
      contextWindow: 128000,
      description: 'Gemini 3.1 Pro Preview via GitHub Copilot',
      releaseDate: '2025-11-15',
    },
    {
      id: 'gpt-5-mini',
      name: 'GPT-5 Mini (Copilot)',
      alias: 'copilot-anthropic-mini',
      contextWindow: 128000,
      description: 'GPT-5 Mini via GitHub Copilot · Fast and efficient',
      releaseDate: '2025-12-01',
    },
  ]
);

export const COPILOT_CODEX_CONTEXT_WINDOW_OVERRIDES: Record<string, number> = {
  'gpt-5.5': 272000,
  'gpt-5.3-codex': 272000,
  'gpt-5.4': 272000,
  'gpt-5.4-mini': 128000,
};
