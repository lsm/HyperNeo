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
};

const models = z.object({ data: z.array(z.object({ id: z.string() })) });

function keyProbe({ providerId, apiKey, region }: KeyCandidate): Probe | null {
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
    default:
      return null;
  }
}

async function requestVerdict(probe: Probe | null): Promise<Verdict> {
  if (!probe) return 'unknown';
  try {
    const response = await fetch(probe.url, {
      method: probe.method ?? 'GET',
      headers: probe.headers,
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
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
  .input(['candidate'])
  .pipe(keyProbe, 'candidate', 'probe')
  .pipe(requestVerdict, 'probe', 'verdict')
  .endAsync('verdict');

export async function checkProviderKey(candidate: KeyCandidate): Promise<Verdict> {
  const result = await runCheck(candidate);
  return result === 'accepted' || result === 'refused' ? result : 'unknown';
}
