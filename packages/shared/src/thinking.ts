import superpipe, { type PipelineAPI } from 'superpipe';
import type { ThinkingOffEffort } from './types/custom-endpoint.ts';

export const THINKING = ['off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type Thinking = (typeof THINKING)[number];

export const THINKING_LABELS: Readonly<Record<Thinking, string>> = {
  off: 'Off',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
  ultra: 'Ultra',
};

const BUDGETS = {
  off: undefined,
  low: 8000,
  medium: 16000,
  high: 24000,
  xhigh: 31999,
  max: 48000,
  ultra: 63999,
} as const satisfies Record<Thinking, number | undefined>;

const LEGACY_THINKING = new Map<string, Thinking>([
  ['think8k', 'low'],
  ['think16k', 'medium'],
  ['think24k', 'high'],
  ['think32k', 'xhigh'],
  ['extra high', 'xhigh'],
  ['think48k', 'max'],
  ['think64k', 'ultra'],
]);

export const THINKING_PATTERN = `^\\s*(?:${[...THINKING, ...LEGACY_THINKING.keys()]
  .map((level) =>
    level.replace(/[a-z ]/g, (letter) =>
      letter === ' ' ? '\\s+' : `[${letter}${letter.toUpperCase()}${letter === 'k' ? 'K' : ''}]`
    )
  )
  .join('|')})\\s*$`;

export function decodeLegacyThinking(
  value: unknown,
  kind: 'level' | 'effort'
): Thinking | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase().replace(/\s+/g, ' ');
  if (kind === 'level' && normalized === 'auto') return 'off';
  return THINKING.find((thinking) => thinking === normalized) ?? LEGACY_THINKING.get(normalized);
}

export function parseThinking(value: unknown): Thinking | undefined {
  return decodeLegacyThinking(value, 'effort');
}

export function thinkingRank(value: unknown): number {
  return THINKING.indexOf(parseThinking(value) ?? 'off');
}

export function sameEffort(a: unknown, b: unknown, adapter: string): boolean {
  if (adapter !== 'hyperneo') return a === b;
  const effort = decodeLegacyThinking(a, 'effort');
  return effort !== undefined && effort === decodeLegacyThinking(b, 'effort');
}

export function thinkingBudget<T extends Thinking>(thinking: T): (typeof BUDGETS)[T] {
  return BUDGETS[thinking];
}

export function thinkingForBudget(tokens: unknown): Thinking | undefined {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return undefined;
  if (tokens <= BUDGETS.low) return 'low';
  if (tokens <= BUDGETS.medium) return 'medium';
  if (tokens <= BUDGETS.high) return 'high';
  return 'xhigh';
}

const CHAT_THINKING = ['low', 'medium', 'high'] as const;
const XHIGH_THINKING = [...CHAT_THINKING, 'xhigh'] as const;
const OXAP_CODEX_EFFORTS = [...XHIGH_THINKING, 'max'] as const;
const XHIGH_RESPONSES_MODELS = new Set([
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gpt-5.3-codex',
  'gpt-5.4',
  'gpt-5.5',
]);

export interface ThinkingTarget {
  provider?: string;
  harness?: string;
  model?: string;
  publishedEfforts?: readonly string[];
  bridge?: 'openai-chat' | 'openai-responses';
  namedEffort?: boolean;
  thinkingOffEffort?: ThinkingOffEffort;
  reopening?: boolean;
}

export function supportedThinking(
  target: ThinkingTarget & { bridge: 'openai-chat'; harness?: undefined }
): typeof CHAT_THINKING;
export function supportedThinking(
  target: ThinkingTarget & { bridge: 'openai-responses'; harness?: undefined }
): readonly (typeof XHIGH_THINKING)[number][];
export function supportedThinking(
  target: ThinkingTarget & {
    namedEffort: true;
    bridge?: undefined;
    harness?: undefined;
    provider?: undefined;
  }
): readonly (typeof CHAT_THINKING)[number][];
export function supportedThinking(target: ThinkingTarget): readonly Thinking[];
export function supportedThinking(target: ThinkingTarget): readonly Thinking[] {
  const { bridge, harness, model, namedEffort, provider, publishedEfforts, reopening } = target;
  if (harness === 'oxap-codex') {
    if (!publishedEfforts) return reopening ? OXAP_CODEX_EFFORTS : [];
    const efforts = OXAP_CODEX_EFFORTS.filter((effort) => publishedEfforts.includes(effort));
    return publishedEfforts.includes('none') ? ['off', ...efforts] : efforts;
  }
  if (bridge === 'openai-chat') return CHAT_THINKING;
  if (bridge === 'openai-responses') {
    return !model || XHIGH_RESPONSES_MODELS.has(model) ? XHIGH_THINKING : CHAT_THINKING;
  }
  const efforts =
    provider === 'anthropic-copilot' ? XHIGH_THINKING : namedEffort ? CHAT_THINKING : THINKING;
  if (!publishedEfforts) return namedEffort ? CHAT_THINKING : [];
  return efforts.filter((effort) => publishedEfforts.includes(effort));
}

export function fitThinking<T extends Thinking>(
  thinking: Thinking,
  supported: readonly T[] | undefined,
  policy: 'down' | 'up' | 'exact'
): T | undefined {
  if (!supported?.length) return undefined;
  if (policy === 'exact') return supported.find((effort) => effort === thinking);

  const supports = (effort: Thinking): effort is T =>
    (supported as readonly Thinking[]).includes(effort);
  const fitted = THINKING.slice(0, THINKING.indexOf(thinking) + 1).findLast(supports);
  return fitted ?? (policy === 'up' ? THINKING.find(supports) : undefined);
}

function selectNativeThinking(
  thinking: Thinking,
  target: ThinkingTarget,
  supported: readonly Thinking[]
): Thinking | ThinkingOffEffort | undefined {
  if (target.harness === 'oxap-codex') return fitThinking(thinking, supported, 'exact');
  if (target.provider === 'anthropic-copilot') {
    return fitThinking(thinking === 'off' ? 'low' : thinking, supported, 'up');
  }
  if (thinking === 'off') return target.thinkingOffEffort;
  return fitThinking(thinking, supported, 'down');
}

export const toNative = (superpipe({})('thinking-to-native') as PipelineAPI)
  .input(['thinking', 'target'])
  .pipe(supportedThinking, 'target', 'supported')
  .pipe(selectNativeThinking, ['thinking', 'target', 'supported'], 'native')
  .end('native') as (
  thinking: Thinking,
  target: ThinkingTarget
) => Thinking | ThinkingOffEffort | undefined;
