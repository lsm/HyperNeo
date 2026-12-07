import { describe, expect, it } from 'vitest';
import {
  decodeLegacyThinking,
  fitThinking,
  parseThinking,
  supportedThinking,
  THINKING,
  THINKING_LABELS,
  thinkingBudget,
  thinkingForBudget,
  toNative,
} from '../src/thinking.ts';

describe('parseThinking', () => {
  it.each(THINKING)('reads canonical %s', (value) => {
    expect(parseThinking(` ${value.toUpperCase()} `)).toBe(value);
  });

  it.each([
    ['think8k', 'low'],
    ['think16k', 'medium'],
    ['think24k', 'high'],
    [' THINK32K ', 'xhigh'],
    ['think48k', 'max'],
    ['think64k', 'ultra'],
    [' Extra \t High ', 'xhigh'],
  ])('only decodes legacy %s as %s through the legacy reader', (value, canonical) => {
    expect(parseThinking(value)).toBeUndefined();
    expect(decodeLegacyThinking(value, 'level')).toBe(canonical);
  });

  it.each(['auto', 'none', 'minimal', 'bogus', 'constructor', '', null, undefined, 8000, {}])(
    'refuses %j as an effort',
    (value) => {
      expect(parseThinking(value)).toBeUndefined();
    }
  );
});

describe('decodeLegacyThinking', () => {
  it('reads Auto only in level fields', () => {
    expect(decodeLegacyThinking(' AUTO ', 'level')).toBe('off');
    expect(decodeLegacyThinking(' AUTO ', 'effort')).toBeUndefined();
    expect(decodeLegacyThinking('unknown', 'level')).toBeUndefined();
    expect(decodeLegacyThinking(null, 'level')).toBeUndefined();
  });
});

describe('thinkingBudget', () => {
  it('preserves every saved budget and label in canonical order', () => {
    expect(THINKING).toEqual(['off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    expect(THINKING.map(thinkingBudget)).toEqual([
      undefined,
      8000,
      16000,
      24000,
      31999,
      48000,
      63999,
    ]);
    expect(THINKING.map((value) => THINKING_LABELS[value])).toEqual([
      'Off',
      'Low',
      'Medium',
      'High',
      'Extra High',
      'Max',
      'Ultra',
    ]);
  });
});

describe('thinkingForBudget', () => {
  it.each([
    [1, 'low'],
    [8000, 'low'],
    [8001, 'medium'],
    [16000, 'medium'],
    [16001, 'high'],
    [24000, 'high'],
    [24001, 'xhigh'],
    [63999, 'xhigh'],
  ])('maps %s tokens to %s at the bridge thresholds', (tokens, effort) => {
    expect(thinkingForBudget(tokens)).toBe(effort);
  });

  it.each([0, -1, NaN, Infinity, -Infinity, '16000', null, false, undefined])(
    'rejects invalid budget %j',
    (tokens) => {
      expect(thinkingForBudget(tokens)).toBeUndefined();
    }
  );
});

describe('fitThinking', () => {
  const supported = ['max', 'low', 'high'] as const;

  it('fits down to the highest supported value at or below the request', () => {
    expect(fitThinking('xhigh', supported, 'down')).toBe('high');
    expect(fitThinking('ultra', supported, 'down')).toBe('max');
    expect(fitThinking('off', supported, 'down')).toBeUndefined();
  });

  it('fits up only when there is no supported value at or below the request', () => {
    expect(fitThinking('medium', supported, 'up')).toBe('low');
    expect(fitThinking('off', supported, 'up')).toBe('low');
    expect(fitThinking('off', ['high', 'medium'], 'up')).toBe('medium');
  });

  it('requires the requested value under the exact policy', () => {
    expect(fitThinking('medium', supported, 'exact')).toBeUndefined();
    expect(fitThinking('high', supported, 'exact')).toBe('high');
    expect(fitThinking('off', ['off'], 'exact')).toBe('off');
  });

  it.each(['down', 'up', 'exact'] as const)('returns no fit with %s and no support', (policy) => {
    expect(fitThinking('high', undefined, policy)).toBeUndefined();
    expect(fitThinking('high', [], policy)).toBeUndefined();
  });
});

describe('supportedThinking', () => {
  it('keeps recognized published values in canonical order', () => {
    const publishedEfforts = ['ultra', 'minimal', 'high', 'think8k', 'low', 'high'];
    expect(supportedThinking({ provider: 'anthropic', harness: 'sdk', publishedEfforts })).toEqual([
      'low',
      'high',
      'ultra',
    ]);
    expect(supportedThinking({ provider: 'anthropic', harness: 'sdk' })).toEqual([]);
  });

  it('caps chat and Responses budgets using the bridge and model', () => {
    const positive = ['low', 'medium', 'high'];
    expect(supportedThinking({ bridge: 'openai-chat', model: 'gpt-5.5' })).toEqual(positive);
    expect(supportedThinking({ bridge: 'openai-responses', model: 'other' })).toEqual(positive);
    for (const model of [
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'gpt-5.3-codex',
      'gpt-5.4',
      'gpt-5.5',
      undefined,
    ]) {
      expect(supportedThinking({ bridge: 'openai-responses', model })).toEqual([
        ...positive,
        'xhigh',
      ]);
    }
  });

  it('filters OXAP Codex to sendable levels and requires published none for off', () => {
    expect(
      supportedThinking({
        harness: 'oxap-codex',
        publishedEfforts: ['off', 'minimal', 'high', 'ultra'],
      })
    ).toEqual(['high']);
    expect(supportedThinking({ harness: 'oxap-codex', publishedEfforts: ['none', 'max'] })).toEqual(
      ['off', 'max']
    );
  });

  it('keeps named-effort endpoints and Copilot within their own ranges', () => {
    expect(supportedThinking({ namedEffort: true })).toEqual(['low', 'medium', 'high']);
    expect(
      supportedThinking({
        provider: 'anthropic-copilot',
        publishedEfforts: ['off', 'xhigh', 'max'],
      })
    ).toEqual(['xhigh']);
  });
});

describe('toNative', () => {
  it('uses exact matching for OXAP Codex and emits off for published none', () => {
    const target = { harness: 'oxap-codex', publishedEfforts: ['none', 'low', 'high', 'ultra'] };
    expect(toNative('off', target)).toBe('off');
    expect(toNative('high', target)).toBe('high');
    expect(toNative('medium', target)).toBeUndefined();
    expect(toNative('ultra', target)).toBeUndefined();
    expect(
      toNative('off', { harness: 'oxap-codex', publishedEfforts: ['off', 'minimal', 'low'] })
    ).toBeUndefined();
  });

  it('reopens OXAP Codex without an effort list only for low through max', () => {
    const target = { harness: 'oxap-codex', reopening: true };
    expect(THINKING.map((value) => toNative(value, target))).toEqual([
      undefined,
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      undefined,
    ]);
    expect(toNative('medium', { ...target, publishedEfforts: [] })).toBeUndefined();
    expect(toNative('medium', { harness: 'oxap-codex' })).toBeUndefined();
  });

  it('fits Copilot off from low and omits effort when discovery fails', () => {
    const target = { provider: 'anthropic-copilot' };
    expect(toNative('off', { ...target, publishedEfforts: ['low', 'high'] })).toBe('low');
    expect(toNative('off', { ...target, publishedEfforts: ['high'] })).toBe('high');
    expect(toNative('ultra', { ...target, publishedEfforts: ['medium', 'xhigh'] })).toBe('xhigh');
    expect(toNative('low', target)).toBeUndefined();
    expect(toNative('low', { ...target, publishedEfforts: [] })).toBeUndefined();
  });

  it('honors custom endpoint overrides and fits SDK effort down', () => {
    expect(toNative('off', { thinkingOffEffort: 'minimal' })).toBe('minimal');
    expect(toNative('off', { namedEffort: true })).toBeUndefined();
    expect(toNative('ultra', { provider: 'anthropic', publishedEfforts: ['high', 'max'] })).toBe(
      'max'
    );
    expect(toNative('max', { namedEffort: true })).toBe('high');
  });
});
