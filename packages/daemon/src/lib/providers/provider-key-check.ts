import type { Provider } from '@hyperneo/shared/provider';
import { CustomEndpointProvider } from './custom-endpoint-provider.ts';
import { buildModelListUrl } from './shared/model-list.ts';
import superpipe from 'superpipe';
import { z } from 'zod';
import { CommandCodeProvider } from './command-code-provider.ts';
import { DeepSeekProvider } from './deepseek-provider.ts';
import { GlmProvider } from './glm-provider.ts';
import { KIMI_REGION_ENDPOINTS, resolveKimiRegion } from './kimi-provider.ts';
import { MinimaxProvider } from './minimax-provider.ts';
import { OllamaProvider } from './ollama-provider.ts';
import { OpencodeProvider } from './opencode-provider.ts';
import { OpenRouterProvider } from './openrouter-provider.ts';

export type KeyCandidate = { providerId: string; apiKey: string; region?: string };
type Verdict = 'accepted' | 'refused' | 'unknown';
type Probe = {
  url: string;
  headers: Record<string, string>;
  method?: 'POST';
  success: z.ZodType;
  challengeHeaders?: Record<string, string>;
};

const models = z.object({ data: z.array(z.object({ id: z.string() })) });

function keyProbe({ providerId, apiKey, region }: KeyCandidate, provider?: Provider): Probe | null {
  if (!apiKey.trim()) return null;
  const headers = { Authorization: `Bearer ${apiKey}` };
  switch (providerId) {
    case 'anthropic':
      return {
        url: 'https://api.anthropic.com/v1/models',
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        success: models,
      };
    case 'glm':
      return { url: GlmProvider.MODEL_LIST_URL, headers, success: models };
    case 'minimax':
      return { url: `${MinimaxProvider.MODEL_LIST_BASE_URL}/models`, headers, success: models };
    case 'kimi': {
      const selected = resolveKimiRegion(region);
      const base = KIMI_REGION_ENDPOINTS[selected].openAiBaseUrl;
      return selected === 'global'
        ? {
            url: `${base}/users/me/balance`,
            headers,
            success: z.object({ data: z.object({ available_balance: z.number() }) }),
          }
        : {
            url: `${base}/usages`,
            headers,
            success: z
              .object({ usage: z.object({}) })
              .or(z.object({ limits: z.array(z.unknown()) })),
          };
    }
    case 'openrouter':
      return {
        url: OpenRouterProvider.KEY_URL,
        headers,
        success: z.object({ data: z.object({ limit: z.number().nullable() }) }),
      };
    case 'deepseek':
      return {
        url: DeepSeekProvider.BALANCE_URL,
        headers,
        success: z.object({ is_available: z.boolean() }),
      };
    case 'opencode':
      return {
        url: OpencodeProvider.USAGE_URL,
        headers,
        success: z.object({ usage: z.object({ rolling: z.object({}) }) }),
      };
    case 'command-code':
      return {
        url: CommandCodeProvider.USAGE_URL,
        headers: { ...headers, ...CommandCodeProvider.sessionHeaders() },
        success: z.object({ credits: z.object({}) }).or(z.object({ windowLimits: z.object({}) })),
      };
    case 'ollama-cloud':
      return {
        url: `${OllamaProvider.CLOUD_BASE_URL}/api/me`,
        method: 'POST',
        headers,
        success: z.object({ name: z.string() }).or(z.object({ email: z.string() })),
      };
    default: {
      if (!(provider instanceof CustomEndpointProvider)) return null;
      const { baseUrl, headers: configured = {} } = provider.getConfig();
      const challengeHeaders = Object.fromEntries(new Headers(configured));
      const credentials = /^(authorization|proxy-authorization|cookie|x-api-key|api-key)$/;
      if (Object.keys(challengeHeaders).some((name) => credentials.test(name))) return null;
      const type = provider.getType();
      const url = buildModelListUrl(baseUrl, type);
      if (new URL(url).protocol !== 'https:') return null;
      if (type === 'anthropic-messages') challengeHeaders['anthropic-version'] ??= '2023-06-01';
      return {
        url,
        headers: type === 'anthropic-messages' ? { 'x-api-key': apiKey } : headers,
        success: type === 'ollama-native' ? z.object({ models: z.array(z.object({})) }) : models,
        challengeHeaders,
      };
    }
  }
}

async function requestVerdict(probe: Probe | null): Promise<Verdict> {
  if (!probe) return 'unknown';
  try {
    const options: RequestInit = {
      method: probe.method ?? 'GET',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    };
    if (probe.challengeHeaders) {
      const anonymous = await fetch(probe.url, { ...options, headers: probe.challengeHeaders });
      await anonymous.body?.cancel();
      if (anonymous.status !== 401 && anonymous.status !== 403) return 'unknown';
    }
    const response = await fetch(probe.url, {
      ...options,
      headers: { ...probe.challengeHeaders, ...probe.headers },
    });
    if (response.status === 401 || response.status === 403) return 'refused';
    if (!response.ok) return 'unknown';
    const body: unknown = await response.json();
    if (body && typeof body === 'object' && 'error' in body) return 'unknown';
    return probe.success.safeParse(body).success ? 'accepted' : 'unknown';
  } catch {
    return 'unknown';
  }
}

const runCheck = superpipe()('check-provider-key')
  .input(['candidate', 'provider'])
  .pipe(keyProbe, ['candidate', 'provider'], 'probe')
  .pipe(requestVerdict, 'probe', 'verdict')
  .endAsync('verdict');

export async function checkProviderKey(
  candidate: KeyCandidate,
  provider?: Provider
): Promise<Verdict> {
  const result = await runCheck(candidate, provider);
  return result === 'accepted' || result === 'refused' ? result : 'unknown';
}
