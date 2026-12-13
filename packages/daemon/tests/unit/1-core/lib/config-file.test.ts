import { describe, expect, test } from 'bun:test';
import {
  DAEMON_CONFIG_KEY_CATALOG,
  DEFAULT_DAEMON_CONFIG,
  type DaemonBehaviorConfig,
} from '@hyperneo/shared';
import {
  type ConfigNotices,
  diffConfig,
  envOverlay,
  loadDaemonConfig,
  parseConfigText,
  planMigration,
  resolveConfig,
} from '../../../../src/lib/config-file';

describe('parseConfigText', () => {
  test('a missing file yields an empty config without problems', () => {
    expect(parseConfigText(undefined)).toEqual({ config: {}, problems: [] });
  });

  test('keeps known keys and reports unknown sections and keys', () => {
    const { config, problems } = parseConfigText(
      JSON.stringify({
        server: { port: 9000, colour: 'blue' },
        nope: { a: 1 },
        logging: 'loud',
      })
    );
    expect(config).toEqual({ server: { port: 9000 } });
    expect(problems).toEqual([
      'config.json: unsupported key server.colour',
      'config.json: unsupported section nope',
      'config.json: section logging must be an object',
    ]);
  });

  test('never throws on bad JSON or a non-object root', () => {
    expect(parseConfigText('{ nope').problems[0]).toStartWith('config.json is not valid JSON');
    expect(parseConfigText('[1]').problems).toEqual(['config.json must hold a JSON object']);
  });
});

describe('parseConfigText with a narrower catalog', () => {
  test('keys outside the catalog are reported, not silently kept', () => {
    const serverOnly = DAEMON_CONFIG_KEY_CATALOG.filter((entry) => entry.family === 'server');
    const { config, problems } = parseConfigText(
      JSON.stringify({ server: { port: 9000 }, flags: { space: true } }),
      serverOnly
    );
    expect(config).toEqual({ server: { port: 9000 } });
    expect(problems).toEqual(['config.json: unsupported section flags']);
  });
});

describe('envOverlay', () => {
  test('maps legacy env names to their catalog keys', () => {
    expect(envOverlay({ HYPERNEO_PORT: '8080', HOST: '0.0.0.0', UNRELATED: 'x' })).toEqual({
      server: { port: '8080', host: '0.0.0.0' },
    });
  });

  test('an empty env var is treated as unset', () => {
    expect(envOverlay({ HYPERNEO_DISABLE_WORKTREES: '', HYPERNEO_PORT: ' ' })).toEqual({});
  });
});

describe('resolveConfig', () => {
  test('env beats the file, the file beats the default', () => {
    const { config, sourceOf, warnings } = resolveConfig({
      file: { server: { port: 9000, host: '0.0.0.0' } },
      env: { server: { port: '8080' } },
    });
    expect(config.server?.port).toBe(8080);
    expect(config.server?.host).toBe('0.0.0.0');
    expect(config.server?.maxSessions).toBe(10);
    expect(sourceOf['server.port']).toBe('env');
    expect(sourceOf['server.host']).toBe('file');
    expect(sourceOf['server.maxSessions']).toBe('default');
    expect(warnings).toEqual([]);
  });

  test('a bad file value warns and falls back to the default', () => {
    const { config, sourceOf, warnings } = resolveConfig({
      file: { server: { port: 'high' }, startup: { disableWorktrees: 'maybe' } },
      env: {},
    });
    expect(config.server?.port).toBe(9283);
    expect(config.startup?.disableWorktrees).toBe(false);
    expect(sourceOf['server.port']).toBe('default');
    expect(warnings).toEqual([
      'config.json: invalid value for startup.disableWorktrees, ignoring it',
      'config.json: invalid value for server.port, ignoring it',
    ]);
  });

  test('file values must have the JSON type of their key', () => {
    const { config, warnings } = resolveConfig({
      file: { server: { port: '9000' }, startup: { disableWorktrees: true } },
      env: {},
    });
    expect(config.server?.port).toBe(9283);
    expect(config.startup?.disableWorktrees).toBe(true);
    expect(warnings).toEqual(['config.json: invalid value for server.port, ignoring it']);
  });

  test('port 0 from env asks for an ephemeral port', () => {
    const { config, sourceOf } = resolveConfig({
      file: { server: { port: 9000 } },
      env: { server: { port: '0' } },
    });
    expect(config.server?.port).toBe(0);
    expect(sourceOf['server.port']).toBe('env');
  });

  test('a fraction for an integer key warns instead of truncating', () => {
    const { config, warnings } = resolveConfig({ file: { server: { port: 0.5 } }, env: {} });
    expect(config.server?.port).toBe(9283);
    expect(warnings).toEqual(['config.json: invalid value for server.port, ignoring it']);
  });

  test('a bad file value warns even when env overrides it', () => {
    const { config, warnings } = resolveConfig({
      file: { server: { port: 'high' } },
      env: { server: { port: '8080' } },
    });
    expect(config.server?.port).toBe(8080);
    expect(warnings).toEqual(['config.json: invalid value for server.port, ignoring it']);
  });

  test('a float env value may use scientific notation', () => {
    expect(
      resolveConfig({ file: {}, env: { models: { temperature: '1e-1' } } }).config.models
        ?.temperature
    ).toBe(0.1);
  });

  test('an invalid env value falls through to the file', () => {
    const { config, sourceOf, warnings } = resolveConfig({
      file: { models: { maxTokens: 4096 } },
      env: { models: { maxTokens: 'lots' } },
    });
    expect(config.models?.maxTokens).toBe(4096);
    expect(sourceOf['models.maxTokens']).toBe('file');
    expect(warnings).toEqual(['MAX_TOKENS: invalid value for models.maxTokens, ignoring it']);
  });
});

describe('planMigration', () => {
  test('copies valid env values the file does not already hold', () => {
    const { patch } = planMigration(
      { HYPERNEO_PORT: '9400', MAX_TOKENS: '999', HOST: '0.0.0.0', MAX_SESSIONS: 'lots' },
      { server: { host: '0.0.0.0' } }
    );
    expect(patch).toEqual({ server: { port: 9400 }, models: { maxTokens: 999 } });
  });

  test('skips blank env values like the daemon does', () => {
    expect(
      planMigration(
        { HYPERNEO_DISABLE_WORKTREES: '', HYPERNEO_PORT: '  ' },
        {
          startup: { disableWorktrees: true },
        }
      ).patch
    ).toEqual({});
  });

  test('never copies env names outside the file catalog, such as secrets', () => {
    expect(planMigration({ ANTHROPIC_API_KEY: 'x', GITHUB_WEBHOOK_SECRET: 'y' }, {})).toEqual({
      patch: {},
      withheld: [],
      rejected: [],
    });
  });

  test('reads env the way the daemon does and names values the file would reject', () => {
    expect(
      planMigration(
        {
          HYPERNEO_OPERATION_LOCK_ACQUIRE_TIMEOUT_MS: '2500ms',
          HYPERNEO_DELIVERY_CONSUMPTION_TIMEOUT_MS: '1.5',
        },
        {}
      )
    ).toEqual({
      patch: { deliveryTiming: { operationLockAcquireTimeoutMs: 2500 } },
      withheld: [],
      rejected: ['deliveryTiming.deliveryConsumptionTimeoutMs'],
    });
  });

  test('names a value the file holds but would reject, even when env matches it', () => {
    expect(
      planMigration(
        { HYPERNEO_DELIVERY_CONSUMPTION_TIMEOUT_MS: '1.5' },
        { deliveryTiming: { deliveryConsumptionTimeoutMs: 1.5 } }
      )
    ).toEqual({
      patch: {},
      withheld: [],
      rejected: ['deliveryTiming.deliveryConsumptionTimeoutMs'],
    });
  });

  test('withholds URLs that carry credentials', () => {
    expect(
      planMigration(
        {
          OPENCODE_MODELS_URL: 'https://example.com/catalog?token=t',
          OLLAMA_BASE_URL: 'https://user:pw@example.com',
          KIMI_BASE_URL: 'https://example.com/t0ken/anthropic',
          OLLAMA_CLOUD_BASE_URL: 'https://cloud.example.com',
        },
        {}
      )
    ).toEqual({
      patch: { providers: { ollamaCloudBaseUrl: 'https://cloud.example.com' } },
      withheld: ['providers.kimiBaseUrl', 'providers.ollamaBaseUrl', 'providers.opencodeModelsUrl'],
      rejected: [],
    });
  });
});

describe('diffConfig', () => {
  test('splits changed keys into live and restart', () => {
    const after = structuredClone(DEFAULT_DAEMON_CONFIG) as Required<DaemonBehaviorConfig>;
    after.deliveryTiming.humanSendSilenceMs = 1;
    after.server.port = 1234;
    expect(diffConfig(DEFAULT_DAEMON_CONFIG, after)).toEqual({
      live: ['deliveryTiming.humanSendSilenceMs'],
      restart: ['server.port'],
    });
    expect(diffConfig(DEFAULT_DAEMON_CONFIG, DEFAULT_DAEMON_CONFIG)).toEqual({
      live: [],
      restart: [],
    });
  });
});

describe('loadDaemonConfig', () => {
  test('an unreadable file warns and the defaults apply', () => {
    const published: ConfigNotices[] = [];
    const { config } = loadDaemonConfig(
      '/data/config.json',
      {},
      DAEMON_CONFIG_KEY_CATALOG,
      () => ({ problem: 'config.json could not be read: EACCES' }),
      (notices) => published.push(notices)
    );
    expect(config.server?.port).toBe(9283);
    expect(published).toEqual([
      { warnings: ['config.json could not be read: EACCES'], overrides: [] },
    ]);
  });

  test('reads the file, overlays env and publishes warnings and env overrides', () => {
    const published: unknown[] = [];
    const reads: string[] = [];
    const { config } = loadDaemonConfig(
      '/data/config.json',
      { HYPERNEO_PORT: '8080', HYPERNEO_LOG_FILE: '/env/log.jsonl' },
      DAEMON_CONFIG_KEY_CATALOG,
      (path) => {
        reads.push(path);
        return { text: JSON.stringify({ server: { port: 9000, host: '0.0.0.0' }, extra: {} }) };
      },
      (notices) => published.push(notices)
    );
    expect(reads).toEqual(['/data/config.json']);
    expect(config.server?.port).toBe(8080);
    expect(config.server?.host).toBe('0.0.0.0');
    expect(published).toEqual([
      {
        warnings: ['config.json: unsupported section extra'],
        overrides: ['HYPERNEO_PORT overrides config server.port'],
      },
    ]);
  });
});
