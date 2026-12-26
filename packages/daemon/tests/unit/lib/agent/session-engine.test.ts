import type { SessionConfig } from '@hyperneo/shared';
import {
  isOxapHarness,
  isOxapModelLocked,
  OXAP_HARNESSES,
  oxapThinkingOptions,
} from '@hyperneo/shared/types/oxap-harnesses';
import { describe, expect, it } from 'vitest';
import {
  codexSessionRefusal,
  decideOxapOpen,
  decideSwitch,
  effectiveOxapConfig,
  engineForProvider,
  oxapModelSwitchRefusal,
  sdkFallbackProviders,
  selectSessionEngine,
  startEffort,
  thinkingRefusal,
} from '../../../../src/lib/agent/session-engine';
import { rankAvailableLines } from '../../../../src/lib/neo/plan-check';
import { DeepSeekProvider } from '../../../../src/lib/providers/deepseek-provider';

describe('selectSessionEngine', () => {
  it('selects the SDK when harness is absent', () => {
    expect(selectSessionEngine(undefined)).toBe('sdk');
  });

  it('selects supported harnesses and rejects unknown values', () => {
    expect(selectSessionEngine('sdk')).toBe('sdk');
    expect(selectSessionEngine('oxap-codex')).toBe('oxap-codex');
    expect(() => selectSessionEngine('unknown')).toThrow();
    expect(() => selectSessionEngine('codex')).toThrow();
  });
});

describe('isOxapHarness', () => {
  it('is true for every OXAP_HARNESSES id and false for the SDK and unknown values', () => {
    for (const id of Object.keys(OXAP_HARNESSES)) expect(isOxapHarness(id)).toBe(true);
    expect(isOxapHarness('oxap-codex')).toBe(true);
    for (const other of ['sdk', 'codex', undefined, 'toString']) {
      expect(isOxapHarness(other)).toBe(false);
    }
  });
});

describe('codexSessionRefusal', () => {
  it('refuses Neo root sessions while allowing an ordinary unattended-free session', () => {
    const config = { harness: 'oxap-codex' } as const;
    expect(codexSessionRefusal(config, false, true)).toMatch(/Neo/);
    expect(codexSessionRefusal(config, false, false)).toBeUndefined();
  });

  it('refuses a plan permission mode and accepts default or strictMcpConfig alone', () => {
    expect(codexSessionRefusal({ permissionMode: 'plan' }, false, false)).toMatch(
      /restriction is not supported/
    );
    expect(codexSessionRefusal({ permissionMode: 'default' }, false, false)).toBeUndefined();
    expect(codexSessionRefusal({ strictMcpConfig: true }, false, false)).toBeUndefined();
  });
});

describe('engineForProvider', () => {
  const record = (config: Record<string, unknown> | undefined) => () =>
    config === undefined ? null : { configJson: JSON.stringify(config) };

  it('reads the harness a provider record names and defaults to Claude Code', () => {
    expect(engineForProvider('anthropic-codex', record({ harness: 'oxap-codex' }))).toBe(
      'oxap-codex'
    );
    expect(engineForProvider('anthropic-codex', record({}))).toBe('sdk');
    expect(engineForProvider('anthropic-codex', record(undefined))).toBe('sdk');
  });

  it('never gives a harness to a provider its row does not list', () => {
    let read = false;
    const spy = () => {
      read = true;
      return { configJson: JSON.stringify({ harness: 'oxap-codex' }) };
    };
    expect(engineForProvider('anthropic', spy)).toBe('sdk');
    expect(read).toBe(false);
  });

  it('refuses a provider record that names an unknown harness', () => {
    expect(() => engineForProvider('anthropic-codex', record({ harness: 'codex' }))).toThrow(
      /unsupported harness/
    );
  });

  it('reads a null config as Claude Code and refuses an unreadable one clearly', () => {
    expect(engineForProvider('anthropic-codex', () => ({ configJson: 'null' }))).toBe('sdk');
    expect(() => engineForProvider('anthropic-codex', () => ({ configJson: '' }))).toThrow(
      /Provider anthropic-codex has an unreadable config/
    );
  });
});

describe('sdkFallbackProviders', () => {
  it('drops only the candidate whose provider record is unreadable or OXAP', () => {
    const records: Record<string, string> = {
      'anthropic-codex': '',
      glm: '{"harness":"oxap-codex"}',
    };
    const providers = [{ id: 'anthropic' }, { id: 'anthropic-codex' }, { id: 'glm' }];
    expect(
      sdkFallbackProviders(providers, (id) =>
        records[id] === undefined ? null : { configJson: records[id] }
      ).map((provider) => provider.id)
    ).toEqual(['anthropic', 'glm']);
    expect(
      sdkFallbackProviders(providers, (id) =>
        id === 'anthropic-codex' ? { configJson: '{"harness":"oxap-codex"}' } : null
      ).map((provider) => provider.id)
    ).toEqual(['anthropic', 'glm']);
  });
});

describe('effectiveOxapConfig', () => {
  const global = { permissionMode: 'plan', sandbox: { enabled: true } };

  it('fills permission and sandbox from global settings when the chat has none', () => {
    expect(effectiveOxapConfig({ model: 'm' }, global as never)).toEqual({
      model: 'm',
      permissionMode: 'plan',
      sandbox: { enabled: true },
    });
    expect(
      effectiveOxapConfig(
        { permissionMode: 'default', sandbox: { enabled: false } },
        global as never
      )
    ).toEqual({ permissionMode: 'default', sandbox: { enabled: false } });
  });

  it('makes a global plan mode a refusal', () => {
    expect(codexSessionRefusal(effectiveOxapConfig({}, global as never), false, false)).toMatch(
      /restriction is not supported/
    );
  });
});

describe('decideSwitch', () => {
  it('lets an OXAP chat keep its provider and refuses every provider change', () => {
    const oxap = { harness: 'oxap-codex', provider: 'anthropic-codex' } as const;
    expect(decideSwitch(oxap, 'anthropic-codex', 'oxap-codex')).toBe(true);
    expect(decideSwitch(oxap, 'anthropic', 'sdk')).toMatch(/cannot change its provider/);
    expect(decideSwitch(oxap, 'other-codex', 'oxap-codex')).toMatch(/cannot change its provider/);
  });

  it('refuses moving a Claude Code chat to an OXAP provider', () => {
    const sdk = { provider: 'anthropic' } as const;
    expect(decideSwitch(sdk, 'anthropic-codex', 'oxap-codex')).toMatch(/cannot move to/);
    expect(decideSwitch(sdk, 'glm', 'sdk')).toBe(true);
  });
});

describe('startEffort', () => {
  it('sends off to a provider whose engine takes no thinking level', () => {
    const on = (harness: string) => () => ({ configJson: JSON.stringify({ harness }) });
    expect(startEffort('anthropic-copilot', 'medium', on('oxap-copilot'))).toBe('off');
    expect(startEffort('opencode', 'medium', on('oxap-opencode-dsh'))).toBe('high');
    expect(startEffort('opencode', 'max', on('oxap-opencode-dsh'))).toBe('max');
    expect(startEffort('anthropic-codex', 'medium', on('oxap-codex'))).toBe('medium');
    expect(startEffort('opencode', 'medium', () => null)).toBe('medium');
    expect(startEffort('opencode', 'medium', () => ({ configJson: '{' }))).toBe('medium');
  });
});

describe('thinkingRefusal', () => {
  it('refuses a thinking level without model support', () => {
    expect(thinkingRefusal('oxap-codex', 'medium')).toMatch(/does not publish support/);
    expect(thinkingRefusal('oxap-deepseek', 'medium')).toMatch(/off, low, high or max/);
    expect(thinkingRefusal('oxap-codex', undefined)).toBeUndefined();
    expect(thinkingRefusal('oxap-deepseek', 'off')).toBeUndefined();
    expect(thinkingRefusal(undefined, 'medium')).toBeUndefined();
  });
});

describe('decideOxapOpen', () => {
  const chat = { harness: 'oxap-codex', provider: 'anthropic-codex', model: 'gpt-5' } as Pick<
    SessionConfig,
    'harness' | 'provider' | 'model'
  >;

  it('opens on the saved adapter after the provider switches back to Claude Code', () => {
    expect(
      decideOxapOpen(chat, { configJson: '{"harnessSettings":{"executable":"/codex"}}' })
    ).toEqual({
      adapter: 'anthropic-codex',
    });
  });

  it('refuses a chat without saved OXAP settings', () => {
    const refusal =
      'This chat ran on OXAP Codex, which this provider no longer uses; start a new chat';
    expect(decideOxapOpen(chat, { configJson: '{}' })).toBe(refusal);
    expect(decideOxapOpen(chat, null)).toBe(refusal);
    expect(decideOxapOpen(chat, { configJson: '{' })).toBe(refusal);
  });

  it('opens a Copilot chat on the adapter for its saved exact model', () => {
    const record = { configJson: '{"harnessSettings":{"executable":"/copilot"}}' };
    const copilot = { harness: 'oxap-copilot', provider: 'anthropic-copilot' } as const;
    expect(decideOxapOpen({ ...copilot, model: 'claude-haiku-4.5' }, record)).toEqual({
      adapter: 'anthropic-copilot:claude-haiku-4.5',
    });
    expect(decideOxapOpen({ ...copilot, model: 'a/b c' }, record)).toEqual({
      adapter: 'anthropic-copilot:a%2Fb%20c',
    });
    expect(decideOxapOpen({ ...copilot, model: '' }, record)).toBe(
      'This Copilot chat has no model.'
    );
  });
});

describe('oxapModelSwitchRefusal', () => {
  it('locks a Copilot chat model once its native session exists', () => {
    const config = { harness: 'oxap-copilot', model: 'claude-haiku-4.5' } as const;
    expect(oxapModelSwitchRefusal(config, 'acp-session', 'gpt-5')).toBe(
      'This Copilot thread has a fixed model. Start a new chat to use another model.'
    );
    expect(oxapModelSwitchRefusal(config, null, 'gpt-5')).toBeUndefined();
    expect(isOxapModelLocked('oxap-copilot', null)).toBe(false);
  });
});

describe('rankAvailableLines', () => {
  it('uses a saved supported effort for the selected model', async () => {
    const [pro] = DeepSeekProvider.MODELS;
    const pack = {
      id: 'route',
      describe: 'route',
      instructions: () => null,
      routeLines: () => [{ provider: pro.provider, model: pro.id, effort: 'max' }],
    };
    const { ranked } = await rankAvailableLines('plan-check', [pro], [pack], null, null);
    expect(ranked[0].line.effort).toBe('max');
    const { fallback } = await rankAvailableLines('plan-check', [pro], [pack], pro.id, null);
    expect(fallback?.effort).toBe('max');
  });

  it('preserves granular defaults and route choices without an enumerated scale', async () => {
    const model = {
      ...DeepSeekProvider.MODELS[0],
      id: 'other',
      provider: 'opencode',
      effortLevels: undefined,
    };
    const pack = {
      id: 'route',
      describe: 'route',
      instructions: () => null,
      routeLines: () => [{ provider: model.provider, model: model.id, effort: 'high' }],
    };
    const rank = (thinkingModes: 'off' | 'granular', packs: (typeof pack)[]) =>
      rankAvailableLines('plan-check', [{ ...model, thinkingModes }], packs, model.id, null);
    expect((await rank('granular', [])).fallback?.effort).toBe('medium');
    expect((await rank('granular', [pack])).fallback?.effort).toBe('high');
    expect((await rank('off', [pack])).fallback?.effort).toBe('off');
    const deepseek = { ...DeepSeekProvider.MODELS[0], provider: 'opencode' };
    expect(oxapThinkingOptions('sdk', deepseek).map(({ value }) => value)).toEqual([
      'off',
      'low',
      'high',
      'max',
    ]);
  });

  it('starts checks with a supported effort or the no-thinking identity', async () => {
    const [pro, flash] = DeepSeekProvider.MODELS;
    const plain = { ...pro, id: 'plain', provider: 'anthropic-copilot', effortLevels: [] };
    const { ranked } = await rankAvailableLines('plan-check', [pro, flash, plain], [], null, null);
    expect(ranked.map(({ line }) => line.effort)).toEqual(['high', 'high', 'off']);
    for (const harness of ['oxap-deepseek', 'oxap-opencode-dsh'] as const) {
      const options = oxapThinkingOptions(harness, pro).map(({ value }) => value);
      expect(options).toEqual(['off', 'low', 'high', 'max']);
      for (const level of options) expect(thinkingRefusal(harness, level, pro.id)).toBeUndefined();
    }
    expect(thinkingRefusal('oxap-copilot', ranked[2].line.effort)).toBeUndefined();
  });
});
