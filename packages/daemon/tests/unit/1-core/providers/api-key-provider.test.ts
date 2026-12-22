import { describe, expect, test } from 'bun:test';
import type { Provider } from '@hyperneo/shared/provider';
import { CommandCodeProvider } from '../../../../src/lib/providers/command-code-provider.ts';
import { DeepSeekProvider } from '../../../../src/lib/providers/deepseek-provider.ts';
import { GlmProvider } from '../../../../src/lib/providers/glm-provider.ts';
import { KimiProvider } from '../../../../src/lib/providers/kimi-provider.ts';
import { MinimaxProvider } from '../../../../src/lib/providers/minimax-provider.ts';
import { OpencodeProvider } from '../../../../src/lib/providers/opencode-provider.ts';
import { OpenRouterProvider } from '../../../../src/lib/providers/openrouter-provider.ts';

type Env = Record<string, string>;
type Create = (env: Env, fetchImpl: typeof fetch) => Provider & { getApiKey(): string | undefined };

const key = (name: string) => ({ type: 'api_key' as const, apiKey: `sk-or-synthetic-${name}` });

const cases: {
  id: string;
  create: Create;
  envNames: string[];
  missingKey: string;
  versions: [number | undefined, number | undefined, number | undefined];
  probesAfterSameKey?: number;
}[] = [
  {
    id: 'deepseek',
    create: (env, fetchImpl) => new DeepSeekProvider(env, fetchImpl),
    envNames: ['DEEPSEEK_API_KEY'],
    missingKey: 'Set DEEPSEEK_API_KEY to enable DeepSeek models.',
    versions: [1, 1, 2],
    probesAfterSameKey: 1,
  },
  {
    id: 'glm',
    create: (env, fetchImpl) => new GlmProvider(env, fetchImpl),
    envNames: ['GLM_API_KEY', 'ZHIPU_API_KEY'],
    missingKey: 'Set GLM_API_KEY or ZHIPU_API_KEY to enable GLM models.',
    versions: [1, 1, 2],
    probesAfterSameKey: 1,
  },
  {
    id: 'minimax',
    create: (env, fetchImpl) => new MinimaxProvider(env, fetchImpl),
    envNames: ['MINIMAX_API_KEY'],
    missingKey: 'Set MINIMAX_API_KEY to enable MiniMax models.',
    versions: [undefined, undefined, undefined],
    probesAfterSameKey: 2,
  },
  {
    id: 'kimi',
    create: (env, fetchImpl) => new KimiProvider(env, undefined, fetchImpl),
    envNames: ['KIMI_API_KEY', 'MOONSHOT_API_KEY'],
    missingKey: 'Set KIMI_API_KEY or MOONSHOT_API_KEY to enable Kimi models.',
    versions: [1, 1, 2],
    probesAfterSameKey: 2,
  },
  {
    id: 'opencode',
    create: (env, fetchImpl) => new OpencodeProvider(env, fetchImpl),
    envNames: ['OPENCODE_API_KEY', 'OPENCODE_GO_API_KEY'],
    missingKey: 'Set OPENCODE_API_KEY with an OpenCode Go key to enable OpenCode Go models.',
    versions: [1, 1, 2],
    probesAfterSameKey: 1,
  },
  {
    id: 'command-code',
    create: (env, fetchImpl) => new CommandCodeProvider(env, fetchImpl),
    envNames: ['COMMAND_CODE_API_KEY'],
    missingKey: 'Set COMMAND_CODE_API_KEY to enable Command Code models.',
    versions: [1, 1, 2],
    probesAfterSameKey: 1,
  },
  {
    id: 'openrouter',
    create: (env, fetchImpl) => new OpenRouterProvider(env, fetchImpl),
    envNames: ['OPENROUTER_API_KEY'],
    missingKey: 'Set OPENROUTER_API_KEY to enable OpenRouter models.',
    versions: [1, 1, 2],
  },
];

function upstream(probeStatus: () => number = () => 200) {
  const probes: string[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).endsWith('/v1/messages')) return Response.json({ data: [] });
    probes.push(new Headers(init?.headers).get('x-api-key') ?? '');
    return Response.json({}, { status: probeStatus() });
  }) as unknown as typeof fetch;
  return { probes, fetchImpl };
}

describe.each(cases)('API key handling of $id', (entry) => {
  test('reads the environment first, then the stored key', () => {
    const { fetchImpl } = upstream();
    for (const name of entry.envNames) {
      const provider = entry.create({ [name]: 'sk-or-env' }, fetchImpl);
      provider.setCredentials?.(key('stored'));
      expect(provider.getApiKey()).toBe('sk-or-env');
    }
    const provider = entry.create({}, fetchImpl);
    expect(provider.isAvailable()).toBe(false);
    expect(provider.getCredentials?.()).toBeNull();
    provider.setCredentials?.(key('stored'));
    expect(provider.getApiKey()).toBe('sk-or-synthetic-stored');
    expect(provider.isAvailable()).toBe(true);
    expect(provider.getCredentials?.()).toEqual(key('stored'));
  });

  test('says which variable to set, and counts key changes', async () => {
    const provider = entry.create({}, upstream().fetchImpl);
    expect(await provider.getAuthStatus?.()).toMatchObject({
      isAuthenticated: false,
      method: 'api_key',
      error: entry.missingKey,
    });
    const versions = [];
    for (const name of ['a', 'a', 'b']) {
      provider.setCredentials?.(key(name));
      const status = await provider.getAuthStatus?.();
      expect(status).toMatchObject({ isAuthenticated: true, method: 'api_key' });
      versions.push(status?.credentialVersion);
    }
    expect(versions).toEqual(entry.versions);
  });
});

const probing = cases.filter((entry) => entry.probesAfterSameKey !== undefined);

describe.each(probing)('key check of $id', (entry) => {
  test('checks a key once until it is set again or replaced', async () => {
    const { probes, fetchImpl } = upstream();
    const provider = entry.create({}, fetchImpl);
    provider.setCredentials?.(key('a'));
    await provider.getModels();
    await provider.getModels();
    expect(probes).toEqual(['sk-or-synthetic-a']);

    provider.setCredentials?.(key('a'));
    await provider.getModels();
    expect(probes).toHaveLength(entry.probesAfterSameKey!);

    provider.setCredentials?.(key('b'));
    await provider.getModels();
    expect(probes).toHaveLength(entry.probesAfterSameKey! + 1);
    expect(probes.at(-1)).toBe('sk-or-synthetic-b');
  });

  test('checks again after a refusal', async () => {
    let status = 401;
    const { probes, fetchImpl } = upstream(() => status);
    const provider = entry.create({}, fetchImpl);
    provider.setCredentials?.(key('a'));
    await provider.getModels().catch(() => undefined);
    status = 200;
    await provider.getModels();
    expect(probes).toHaveLength(2);
  });
});

test.each(probing.filter((entry) => entry.id !== 'command-code'))(
  'simultaneous readers of $id share one key check',
  async (entry) => {
    const { probes, fetchImpl } = upstream();
    const provider = entry.create({}, fetchImpl);
    provider.setCredentials?.(key('a'));
    await Promise.all([provider.getModels(), provider.getModels()]);
    expect(probes).toHaveLength(1);
  }
);
