import { describe, expect, test } from 'bun:test';
import { OXAP_HARNESSES, type OxapHarness } from '@hyperneo/shared/types/oxap-harnesses';
import {
  buildHubConfig,
  copilotModelRefusal,
  hubRestartKey,
} from '../../../../src/lib/oxap/oxap-hub-config';

describe('copilotModelRefusal', () => {
  const loaded = (adapter: string) => adapter === 'anthropic-copilot:claude-haiku-4.5';

  test('accepts an exact catalog model the running hub has loaded', () => {
    expect(copilotModelRefusal('claude-haiku-4.5', loaded, ['claude-haiku-4.5'])).toBeUndefined();
    expect(copilotModelRefusal('claude-haiku-4.5', loaded)).toBeUndefined();
  });

  test('does not refuse a model while the catalog has not loaded', () => {
    expect(copilotModelRefusal('claude-haiku-4.5', loaded, [])).toBeUndefined();
  });

  test('refuses a model the catalog does not list by its exact id', () => {
    expect(copilotModelRefusal('copilot-haiku', loaded, ['claude-haiku-4.5'])).toBe(
      'Copilot has no model "copilot-haiku". Choose one from the model list.'
    );
  });

  test('refuses a model the running hub has not loaded', () => {
    expect(copilotModelRefusal('gpt-5', loaded, ['gpt-5'])).toBe(
      'The running OXAP hub has not loaded Copilot model "gpt-5". Save Copilot in Settings → Providers or restart HyperNeo to load it.'
    );
  });
});

describe('OXAP Copilot', () => {
  const copilot = {
    providerId: 'anthropic-copilot',
    configJson: JSON.stringify({
      harness: 'oxap-copilot',
      harnessSettings: { executable: '/synthetic/bin/copilot' },
    }),
  };

  test('registers one ACP adapter per exact model with the model in one argv value', () => {
    const result = buildHubConfig(
      [copilot],
      OXAP_HARNESSES,
      { HOME: '/h', PATH: '/usr/bin', COPILOT_HOME: '/c' },
      {},
      '/synthetic/state',
      ['claude-haiku-4.5', '--allow-all a/b', 'bad\nmodel']
    );
    const entry = {
      type: 'acp',
      executable: '/synthetic/bin/copilot',
      environment: ['HOME', 'PATH', 'COPILOT_HOME'],
      any_directory: true,
    };
    expect(result).toEqual({
      value: {
        adapters: {
          'anthropic-copilot:claude-haiku-4.5': {
            ...entry,
            args: ['--acp', '--model=claude-haiku-4.5'],
          },
          'anthropic-copilot:--allow-all%20a%2Fb': {
            ...entry,
            args: ['--acp', '--model=--allow-all a/b'],
          },
        },
        environment: { HOME: '/h', PATH: '/usr/bin', COPILOT_HOME: '/c' },
      },
    });
  });

  test('keeps model adapters out of the hub restart key', () => {
    const base = {
      adapters: { 'anthropic-codex': { type: 'codex' } },
      environment: { HOME: '/h' },
    };
    const expanded = {
      ...base,
      adapters: { ...base.adapters, 'anthropic-copilot:gpt-5': { type: 'acp' } },
    };
    const more = {
      ...expanded,
      adapters: { ...expanded.adapters, 'anthropic-copilot:gpt-5.5': { type: 'acp' } },
    };
    expect(hubRestartKey(more)).toEqual(hubRestartKey(expanded));
    expect(hubRestartKey(expanded)).toEqual({ ...base, copilotModels: true });
    expect(hubRestartKey(base)).toEqual({ ...base, copilotModels: false });
  });

  test('reads the exact ACP session id from a canonical link only', () => {
    const row = OXAP_HARNESSES['oxap-copilot'];
    expect(row.nativeId('acp://sessions/5f0c-1a')).toBe('5f0c-1a');
    expect(row.nativeId('acp://sessions/a%2Fb%20c%25d%C3%A9')).toBe('a/b c%dé');
    for (const link of [
      'acp://sessions/',
      'acp://sessions/a%2fb',
      'acp://sessions/%61',
      'acp://sessions/a/b',
      'acp://sessions/%C3',
      'deepseek://sessions/abc',
    ])
      expect(row.nativeId(link)).toBeUndefined();
  });
});

const codex = (providerId: string, settings: Record<string, string> = {}) => ({
  providerId,
  configJson: JSON.stringify({
    harness: 'oxap-codex',
    harnessSettings: { executable: '/synthetic/bin/codex', ...settings },
  }),
});

describe('OXAP DeepSeek', () => {
  test('keeps the exact session id from the hub work status link', () => {
    const harnesses: Readonly<Record<string, OxapHarness>> = OXAP_HARNESSES;
    const row = harnesses['oxap-deepseek'];
    expect(row?.providers).toContain('deepseek');
    expect(row.nativeId('deepseek://sessions/literal%2Fsegment/next?x=1#end')).toBe(
      'literal%2Fsegment/next?x=1#end'
    );
    expect(row.nativeId('codex://threads/literal%2Fsegment')).toBeUndefined();
  });
});

describe('buildHubConfig', () => {
  test('gives each OXAP provider its own adapter entry and lists environment names only', () => {
    const result = buildHubConfig(
      [codex('anthropic-codex'), { providerId: 'anthropic', configJson: '{}' }],
      OXAP_HARNESSES,
      { HOME: '/synthetic/home', CODEX_HOME: '/synthetic/codex-home', PATH: '/usr/bin' },
      {},
      '/synthetic/state'
    );
    expect(result).toEqual({
      value: {
        adapters: {
          'anthropic-codex': {
            type: 'codex',
            executable: '/synthetic/bin/codex',
            environment: ['HOME', 'CODEX_HOME'],
            any_directory: true,
            approval_policy: 'on-request',
            sandbox: 'workspace-write',
          },
        },
        environment: { HOME: '/synthetic/home', CODEX_HOME: '/synthetic/codex-home' },
      },
    });
  });

  test('lists CODEX_HOME only when the human has set one', () => {
    const result = buildHubConfig(
      [codex('anthropic-codex')],
      OXAP_HARNESSES,
      { HOME: '/h' },
      {},
      '/synthetic/state'
    );
    expect(result).toMatchObject({
      value: {
        adapters: { 'anthropic-codex': { environment: ['HOME'] } },
        environment: { HOME: '/h' },
      },
    });
  });

  test('leaves out a provider whose harness setting is not an absolute path', () => {
    expect(
      buildHubConfig(
        [codex('anthropic-codex', { executable: 'codex' })],
        OXAP_HARNESSES,
        {},
        {},
        '/synthetic/state'
      )
    ).toEqual({ value: { adapters: {}, environment: {} } });
  });

  test('puts a provider key only in the hub environment, never in the adapter entry', () => {
    const keyed: OxapHarness = {
      ...OXAP_HARNESSES['oxap-codex'],
      providers: ['anthropic-codex'],
      key: 'SYNTHETIC_API_KEY',
    };
    const harnesses = { 'oxap-codex': keyed };
    const same = buildHubConfig(
      [codex('anthropic-codex')],
      harnesses,
      {},
      {
        'anthropic-codex': 'sk-synthetic-a',
      },
      '/synthetic/state'
    );
    expect(same).toMatchObject({
      value: {
        adapters: { 'anthropic-codex': { environment: ['SYNTHETIC_API_KEY'] } },
        environment: { SYNTHETIC_API_KEY: 'sk-synthetic-a' },
      },
    });
    expect(JSON.stringify((same as { value: { adapters: unknown } }).value.adapters)).not.toContain(
      'sk-synthetic-a'
    );
  });

  test('skips an unreadable provider record instead of failing every OXAP chat', () => {
    expect(
      buildHubConfig(
        [{ providerId: 'anthropic-codex', configJson: '{' }],
        OXAP_HARNESSES,
        {},
        {},
        '/synthetic/state'
      )
    ).toEqual({ value: { adapters: {}, environment: {} } });
  });
});
