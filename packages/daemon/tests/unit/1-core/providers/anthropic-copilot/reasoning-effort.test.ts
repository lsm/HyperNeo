import { describe, expect, it } from 'bun:test';
import type { CopilotClient } from '@github/copilot-sdk';
import {
  createReasoningSupport,
  reasoningEffortForLevel,
} from '../../../../../src/lib/providers/anthropic-copilot/reasoning-effort';

describe('reasoningEffortForLevel', () => {
  it('maps each HyperNeo thinking level to an effort, and nothing without a level', () => {
    expect(
      ['off', 'think8k', 'think16k', 'think24k', 'think32k', 'think48k', 'think64k'].map((level) =>
        reasoningEffortForLevel(level, ['low', 'medium', 'high', 'xhigh'])
      )
    ).toEqual(['low', 'low', 'medium', 'high', 'xhigh', 'xhigh', 'xhigh']);
    expect(reasoningEffortForLevel(undefined, ['low'])).toBeUndefined();
  });
});

describe('reasoningEffortForLevel', () => {
  it('uses the highest supported effort at or below the request, else the lowest', () => {
    expect(reasoningEffortForLevel('xhigh', ['low', 'medium', 'high'])).toBe('high');
    expect(reasoningEffortForLevel('medium', ['high', 'low'])).toBe('low');
    expect(reasoningEffortForLevel('low', ['medium', 'high'])).toBe('medium');
    expect(reasoningEffortForLevel('high', [])).toBeUndefined();
    expect(reasoningEffortForLevel(undefined, ['low'])).toBeUndefined();
  });
});

describe('createReasoningSupport', () => {
  it('lists models once per window and reports none for models without reasoning', async () => {
    let listings = 0;
    let now = 0;
    const client = {
      listModels: async () => {
        listings++;
        return [
          {
            id: 'gpt-5.5',
            capabilities: { supports: { reasoningEffort: true } },
            supportedReasoningEfforts: ['low', 'high'],
          },
          { id: 'gemini', capabilities: { supports: { reasoningEffort: false } } },
        ];
      },
    } as unknown as CopilotClient;
    const support = createReasoningSupport(client, () => now);
    expect(await support('gpt-5.5')).toEqual(['low', 'high']);
    expect(await support('gemini')).toEqual([]);
    expect(listings).toBe(1);
    now += 11 * 60_000;
    await support('gpt-5.5');
    expect(listings).toBe(2);
  });
});
