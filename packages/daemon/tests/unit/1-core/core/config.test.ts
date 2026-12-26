import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { LogLevel } from '@hyperneo/shared';
import { getConfig } from '../../../../src/config';
import { getDeliveryConfig, readConfigFamily } from '../../../../src/lib/config-file';
import { isSpaceEnabled, loadExtensionSchemas } from '../../../../src/lib/space-module-loader';
import { registerWorkAdapter, workAdapterTraits } from '../../../../src/storage/schema/extensions';
import {
  isConnectorsLayerEnabled,
  readSpaceEventSettings,
} from '../../../../../space/src/settings';
import { computeCopilotBufferTokens } from '../../../../src/lib/providers/anthropic-copilot/context-usage';
import { KimiProvider } from '../../../../src/lib/providers/kimi-provider';

let originalEnv: NodeJS.ProcessEnv;
let dataDir: string;

beforeEach(() => {
  originalEnv = { ...process.env };
  dataDir = mkdtempSync(join(tmpdir(), 'hyperneo-config-'));
  process.env.HYPERNEO_DATA_DIR = dataDir;
});

afterEach(() => {
  process.env = originalEnv;
  rmSync(dataDir, { recursive: true, force: true });
});

describe('getConfig', () => {
  test('delivery settings come from the file with legacy env precedence', () => {
    writeFileSync(
      join(dataDir, 'config.json'),
      JSON.stringify({
        deliveryTiming: { humanSendSilenceMs: 123, operationLockAcquireTimeoutMs: 456 },
        deliveryPolicy: { jobQueueMaxConcurrent: 2, messageDeliveryMaxRetries: 4 },
      })
    );
    getConfig();
    writeFileSync(join(dataDir, 'config.json'), '{}');
    const { deliveryTiming, deliveryPolicy } = getDeliveryConfig({
      HYPERNEO_HUMAN_SEND_SILENCE_MS: '99ms',
      HYPERNEO_DELIVERY_CONSUMPTION_TIMEOUT_MS: '1e3',
      HYPERNEO_MESSAGE_DELIVERY_MAX_RETRIES: '7',
    });
    expect(deliveryTiming).toMatchObject({
      humanSendSilenceMs: 99,
      operationLockAcquireTimeoutMs: 456,
      deliveryConsumptionTimeoutMs: 1000,
    });
    expect(deliveryPolicy).toEqual({
      jobQueueMaxConcurrent: 2,
      messageDeliveryMaxRetries: 7,
      messageDeliveryMaxConcurrent: 64,
    });
    expect(getDeliveryConfig({}).deliveryPolicy.messageDeliveryMaxRetries).toBe(4);
  });

  test('returns default values when no overrides or env vars', () => {
    delete process.env.HYPERNEO_PORT;
    delete process.env.HOST;
    delete process.env.DB_PATH;
    delete process.env.DEFAULT_MODEL;
    delete process.env.MAX_TOKENS;
    delete process.env.TEMPERATURE;
    delete process.env.MAX_SESSIONS;
    delete process.env.HYPERNEO_MAX_SUBSCRIPTIONS_PER_CLIENT;
    delete process.env.HYPERNEO_LOG_FILE;
    delete process.env.HYPERNEO_LOG_MAX_BYTES;
    delete process.env.HYPERNEO_LOG_RETAINED_FILES;
    delete process.env.HYPERNEO_LOG_MAX_PENDING_BYTES;
    process.env.NODE_ENV = 'production';

    const config = getConfig();

    expect(config.port).toBe(9283);
    expect(config.host).toBe('127.0.0.1');
    expect(config.dbPath).toBe(join(dataDir, 'data', 'daemon.db'));
    expect(config.defaultModel).toBe('default');
    expect(config.maxTokens).toBe(8192);
    expect(config.temperature).toBe(1.0);
    expect(config.maxSessions).toBe(10);
    expect(config.maxSubscriptionsPerClient).toBe(128);
    expect(config.nodeEnv).toBe('production');
    expect(config.structuredLogFilePath).toBe(join(dataDir, 'logs', 'daemon.jsonl'));
    expect(config.structuredLogMaxBytes).toBe(10 * 1024 * 1024);
    expect(config.structuredLogRetainedFiles).toBe(5);
    expect(config.structuredLogMaxPendingBytes).toBe(2 * 1024 * 1024);
  });

  test('ignores the removed OAP environment variables; the hub comes from settings', () => {
    process.env.HYPERNEO_OAP_BINARY_PATH = '/synthetic/bin/oapx';
    process.env.HYPERNEO_OAP_VERSION = 'synthetic-1';
    process.env.HYPERNEO_OAP_SHA256 = 'a'.repeat(64);
    process.env.HYPERNEO_OAP_CODEX_EXECUTABLE = '/synthetic/bin/codex';
    process.env.HYPERNEO_OAP_CODEX_HOME = '/synthetic/codex-home';
    try {
      expect(getConfig()).not.toHaveProperty('oap');
    } finally {
      for (const name of ['BINARY_PATH', 'VERSION', 'SHA256', 'CODEX_EXECUTABLE', 'CODEX_HOME'])
        delete process.env[`HYPERNEO_OAP_${name}`];
    }
  });

  test('uses environment variables when set', () => {
    process.env.HYPERNEO_PORT = '8080';
    process.env.HOST = '127.0.0.1';
    process.env.DB_PATH = '/custom/path/db.sqlite';
    process.env.DEFAULT_MODEL = 'claude-opus-4-20250514';
    process.env.MAX_TOKENS = '4096';
    process.env.TEMPERATURE = '0.5';
    process.env.MAX_SESSIONS = '20';
    process.env.HYPERNEO_MAX_SUBSCRIPTIONS_PER_CLIENT = '256';
    process.env.NODE_ENV = 'production';

    const config = getConfig();

    expect(config.port).toBe(8080);
    expect(config.host).toBe('127.0.0.1');
    expect(config.dbPath).toBe('/custom/path/db.sqlite');
    expect(config.defaultModel).toBe('claude-opus-4-20250514');
    expect(config.maxTokens).toBe(4096);
    expect(config.temperature).toBe(0.5);
    expect(config.maxSessions).toBe(20);
    expect(config.maxSubscriptionsPerClient).toBe(256);
  });

  test('preserves explicit all-interface hosts from the environment and overrides', () => {
    process.env.HOST = '0.0.0.0';
    expect(getConfig().host).toBe('0.0.0.0');
    expect(getConfig({ host: '127.0.0.1' }).host).toBe('127.0.0.1');

    delete process.env.HOST;
    expect(getConfig({ host: '0.0.0.0' }).host).toBe('0.0.0.0');
  });

  test('HYPERNEO_MAX_SUBSCRIPTIONS_PER_CLIENT fails closed to the default on invalid input', () => {
    process.env.HYPERNEO_MAX_SUBSCRIPTIONS_PER_CLIENT = 'not-a-number';
    expect(getConfig().maxSubscriptionsPerClient).toBe(128);

    process.env.HYPERNEO_MAX_SUBSCRIPTIONS_PER_CLIENT = '0';
    expect(getConfig().maxSubscriptionsPerClient).toBe(128);

    process.env.HYPERNEO_MAX_SUBSCRIPTIONS_PER_CLIENT = '-5';
    expect(getConfig().maxSubscriptionsPerClient).toBe(128);

    process.env.HYPERNEO_MAX_SUBSCRIPTIONS_PER_CLIENT = '1000000oops';
    expect(getConfig().maxSubscriptionsPerClient).toBe(128);

    process.env.HYPERNEO_MAX_SUBSCRIPTIONS_PER_CLIENT = '1e3';
    expect(getConfig().maxSubscriptionsPerClient).toBe(128);

    process.env.HYPERNEO_MAX_SUBSCRIPTIONS_PER_CLIENT = '12.5';
    expect(getConfig().maxSubscriptionsPerClient).toBe(128);
  });

  test('configures and disables structured file logging', () => {
    process.env.NODE_ENV = 'test';
    delete process.env.HYPERNEO_LOG_FILE;
    expect(getConfig().structuredLogFilePath).toBeUndefined();

    process.env.HYPERNEO_LOG_FILE = '/tmp/hyperneo-daemon.jsonl';
    process.env.HYPERNEO_LOG_MAX_BYTES = '1234';
    process.env.HYPERNEO_LOG_RETAINED_FILES = '3';
    process.env.HYPERNEO_LOG_MAX_PENDING_BYTES = '5678';
    expect(getConfig()).toMatchObject({
      structuredLogFilePath: '/tmp/hyperneo-daemon.jsonl',
      structuredLogMaxBytes: 1234,
      structuredLogRetainedFiles: 3,
      structuredLogMaxPendingBytes: 5678,
    });

    process.env.HYPERNEO_LOG_FILE = 'OFF';
    expect(getConfig().structuredLogFilePath).toBeUndefined();
  });

  test('structured log overrides take precedence and invalid bounds fail closed', () => {
    process.env.HYPERNEO_LOG_FILE = '/env/log.jsonl';
    process.env.HYPERNEO_LOG_MAX_BYTES = 'invalid';
    process.env.HYPERNEO_LOG_RETAINED_FILES = '0';
    process.env.HYPERNEO_LOG_MAX_PENDING_BYTES = '-1';

    expect(
      getConfig({
        structuredLogFilePath: '/override/log.jsonl',
        structuredLogMaxBytes: 2048,
        structuredLogRetainedFiles: 2,
        structuredLogMaxPendingBytes: 4096,
      })
    ).toMatchObject({
      structuredLogFilePath: '/override/log.jsonl',
      structuredLogMaxBytes: 2048,
      structuredLogRetainedFiles: 2,
      structuredLogMaxPendingBytes: 4096,
    });

    expect(
      getConfig({
        structuredLogFilePath: null,
        structuredLogMaxBytes: 0,
        structuredLogRetainedFiles: -1,
        structuredLogMaxPendingBytes: Number.NaN,
      })
    ).toMatchObject({
      structuredLogFilePath: undefined,
      structuredLogMaxBytes: 10 * 1024 * 1024,
      structuredLogRetainedFiles: 5,
      structuredLogMaxPendingBytes: 2 * 1024 * 1024,
    });
  });

  test('reads config.json from the data dir; env beats the file and a CLI flag beats env', () => {
    delete process.env.HYPERNEO_PORT;
    delete process.env.MAX_SESSIONS;
    writeFileSync(
      join(dataDir, 'config.json'),
      JSON.stringify({ server: { port: 9100, maxSessions: 3 } })
    );
    expect(getConfig()).toMatchObject({ port: 9100, maxSessions: 3 });

    process.env.HYPERNEO_PORT = '9200';
    expect(getConfig()).toMatchObject({ port: 9200, maxSessions: 3 });
    expect(getConfig({ port: 9300 }).port).toBe(9300);
  });

  test('applies provider defaults from the file below environment and session choices', () => {
    delete process.env.COPILOT_BUFFER_EXHAUSTION_THRESHOLD;
    writeFileSync(
      join(dataDir, 'config.json'),
      JSON.stringify({
        providers: { kimiRegion: 'global', copilotBufferExhaustionThreshold: 0.75 },
      })
    );
    getConfig();
    const kimi = new KimiProvider({});
    expect(kimi.getRoutedModelId('kimi-for-coding')).toBe('kimi-k2.7-code');
    expect(kimi.getRoutedModelId('kimi-for-coding', { region: 'china' })).toBe('kimi-for-coding');
    const china = new KimiProvider({ KIMI_REGION: 'china' });
    expect(china.getRoutedModelId('kimi-for-coding')).toBe('kimi-for-coding');
    expect(computeCopilotBufferTokens('model', 1000)).toBe(250);
    process.env.COPILOT_BUFFER_EXHAUSTION_THRESHOLD = '0.5';
    expect(computeCopilotBufferTokens('model', 1000)).toBe(500);
  });

  test('config.json does not set the workspace; env keeps choosing it', () => {
    process.env.HYPERNEO_WORKSPACE_ROOT = '/env/workspace';
    delete process.env.HYPERNEO_WORKSPACE_PATH;
    writeFileSync(
      join(dataDir, 'config.json'),
      JSON.stringify({ paths: { workspacePath: '/file/workspace' } })
    );
    expect(getConfig().workspaceRoot).toBe('/env/workspace');
  });

  test('file flags apply until overridden by the legacy switches', () => {
    delete process.env.HYPERNEO_SPACE;
    delete process.env.HYPERNEO_WORKFLOW_CONNECTORS;
    writeFileSync(
      join(dataDir, 'config.json'),
      JSON.stringify({
        flags: { space: true, workflowConnectors: false, useDevProxy: true },
      })
    );
    getConfig();
    writeFileSync(join(dataDir, 'config.json'), '{}');
    expect(isSpaceEnabled()).toBe(true);
    expect(isConnectorsLayerEnabled()).toBe(false);
    process.env.HYPERNEO_SPACE = '';
    process.env.HYPERNEO_WORKFLOW_CONNECTORS = '';
    expect(isSpaceEnabled()).toBe(false);
    expect(isConnectorsLayerEnabled()).toBe(true);
    expect(readConfigFamily('flags', {}).useDevProxy).toBe(true);
    expect(readConfigFamily('flags', { HYPERNEO_USE_DEV_PROXY: '' }).useDevProxy).toBe(false);
    process.env.HYPERNEO_SPACE = '1';
    process.env.HYPERNEO_WORKFLOW_CONNECTORS = '1';
    expect(isSpaceEnabled()).toBe(false);
    expect(isConnectorsLayerEnabled()).toBe(true);
  });

  test('Space event settings keep file values, defaults and legacy numeric overrides', () => {
    writeFileSync(
      join(dataDir, 'config.json'),
      JSON.stringify({
        spaceEvents: { externalEventDigestCountCap: 2, externalEventDigestSafetyMs: 500 },
      })
    );
    getConfig();
    writeFileSync(join(dataDir, 'config.json'), '{}');
    expect(
      readSpaceEventSettings({
        HYPERNEO_EXTERNAL_EVENT_DIGEST_SAFETY_MS: '1e3',
        HYPERNEO_EXTERNAL_EVENT_RENDER_DRAIN_MS: '0',
      })
    ).toEqual({
      externalEventDigestIdleDebounceMs: 30000,
      externalEventDigestCountCap: 2,
      externalEventDigestSafetyMs: 1000,
      externalEventRenderDrainMs: 30000,
    });
  });

  test('config.json ignores settings nothing reads yet', () => {
    delete process.env.HYPERNEO_DISABLE_WORKTREES;
    writeFileSync(
      join(dataDir, 'config.json'),
      JSON.stringify({ startup: { notASetting: true, disableWorktrees: true } })
    );
    expect(getConfig()).toMatchObject({ disableWorktrees: true });
    expect(getConfig()).not.toHaveProperty('notASetting');
  });

  test('an unreadable config.json does not stop getConfig', () => {
    delete process.env.HYPERNEO_PORT;
    mkdirSync(join(dataDir, 'config.json'));
    expect(getConfig().port).toBe(9283);
  });

  test('HYPERNEO_PORT sets the port', () => {
    process.env.HYPERNEO_PORT = '9983';

    const config = getConfig();

    expect(config.port).toBe(9983);
  });

  test('PORT env var is ignored (no longer a fallback)', () => {
    delete process.env.HYPERNEO_PORT;
    process.env.PORT = '8080';

    const config = getConfig();

    expect(config.port).toBe(9283);
  });

  test('CLI port override takes precedence over HYPERNEO_PORT', () => {
    process.env.HYPERNEO_PORT = '7777';

    const config = getConfig({ port: 3000 });

    expect(config.port).toBe(3000);
  });

  test('CLI host override takes precedence over env var', () => {
    process.env.HOST = '127.0.0.1';

    const config = getConfig({ host: 'localhost' });

    expect(config.host).toBe('localhost');
  });

  test('CLI dbPath override takes precedence over env var', () => {
    process.env.DB_PATH = '/env/path/db.sqlite';

    const config = getConfig({ dbPath: '/cli/path/db.sqlite' });

    expect(config.dbPath).toBe('/cli/path/db.sqlite');
  });

  test('CLI workspace override takes precedence over env var', () => {
    process.env.HYPERNEO_WORKSPACE_ROOT = '/env/workspace';

    const config = getConfig({ workspaceRoot: '/cli/workspace' });

    expect(config.workspaceRoot).toBe('/cli/workspace');
  });

  test('HYPERNEO_WORKSPACE_PATH selects the instance user folder and CLI wins', () => {
    process.env.HYPERNEO_WORKSPACE_PATH = '/synthetic/HyperNeo-Rui';
    process.env.HYPERNEO_WORKSPACE_ROOT = '/old/workspace';
    expect(getConfig().workspaceRoot).toBe('/synthetic/HyperNeo-Rui');
    expect(getConfig({ workspaceRoot: '/cli/HyperNeo' }).workspaceRoot).toBe('/cli/HyperNeo');
  });

  test('DB_PATH env var takes precedence over default path', () => {
    process.env.DB_PATH = '/custom/database.db';

    const config = getConfig();

    expect(config.dbPath).toBe('/custom/database.db');
  });

  test('isolated DB files derive distinct per-database log paths', () => {
    process.env.NODE_ENV = 'production';

    process.env.DB_PATH = '/tmp/hyperneo-worktree-a.db';
    const a = getConfig().structuredLogFilePath;
    process.env.DB_PATH = '/tmp/hyperneo-worktree-b.db';
    const b = getConfig().structuredLogFilePath;

    expect(a).toBe('/tmp/logs/hyperneo-worktree-a.db.jsonl');
    expect(b).toBe('/tmp/logs/hyperneo-worktree-b.db.jsonl');
    expect(a).not.toBe(b);
  });

  test('same-stem DBs with different extensions derive distinct log paths', () => {
    process.env.NODE_ENV = 'production';

    process.env.DB_PATH = '/tmp/hyperneo.db';
    const a = getConfig().structuredLogFilePath;
    process.env.DB_PATH = '/tmp/hyperneo.sqlite';
    const b = getConfig().structuredLogFilePath;

    expect(a).toBe('/tmp/logs/hyperneo.db.jsonl');
    expect(b).toBe('/tmp/logs/hyperneo.sqlite.jsonl');
    expect(a).not.toBe(b);
  });

  test('relative custom DB paths derive distinct per-database log paths', () => {
    process.env.NODE_ENV = 'production';

    process.env.DB_PATH = 'worktree-a.db';
    const a = getConfig().structuredLogFilePath;
    process.env.DB_PATH = 'worktree-b.db';
    const b = getConfig().structuredLogFilePath;

    expect(a).toBe(join(process.cwd(), 'logs', 'worktree-a.db.jsonl'));
    expect(b).toBe(join(process.cwd(), 'logs', 'worktree-b.db.jsonl'));
    expect(a).not.toBe(b);
  });

  test('structured log retained-file overrides are capped like the env fallback', () => {
    process.env.NODE_ENV = 'production';

    const config = getConfig({ structuredLogRetainedFiles: Number.MAX_SAFE_INTEGER });

    expect(config.structuredLogRetainedFiles).toBe(1_000);
  });

  test('default database path is data/daemon.db in the data directory', () => {
    delete process.env.DB_PATH;
    process.env.NODE_ENV = 'production';

    const config = getConfig();

    expect(config.dbPath).toBe(join(dataDir, 'data', 'daemon.db'));
  });

  test('reads API key from env var', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-test-key';

    const config = getConfig();

    expect(config.anthropicApiKey).toBe('sk-test-key');
  });

  test('reads OAuth token from env var', () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'oauth-token-123';

    const config = getConfig();

    expect(config.claudeCodeOAuthToken).toBe('oauth-token-123');
  });

  test('reads auth token from env var', () => {
    process.env.ANTHROPIC_AUTH_TOKEN = 'auth-token-456';

    const config = getConfig();

    expect(config.anthropicAuthToken).toBe('auth-token-456');
  });

  test('sql query observability defaults on outside tests and off in test env', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.HYPERNEO_SQL_QUERY_OBSERVABILITY;
    delete process.env.HYPERNEO_SQL_QUERY_SLOW_THRESHOLD_MS;
    delete process.env.HYPERNEO_SQL_QUERY_SUMMARY_INTERVAL_MS;
    delete process.env.HYPERNEO_SQL_QUERY_MAX_QUERY_GROUPS;
    delete process.env.HYPERNEO_SQL_QUERY_SUMMARY_LIMIT;
    expect(getConfig().sqlQueryObservability).toEqual({
      slowThresholdMs: 250,
      summaryIntervalMs: 300_000,
      maxQueryGroups: 500,
      summaryQueryLimit: 10,
    });

    process.env.NODE_ENV = 'test';
    expect(getConfig().sqlQueryObservability).toBeUndefined();

    process.env.HYPERNEO_SQL_QUERY_OBSERVABILITY = '1';
    expect(getConfig().sqlQueryObservability).toBeDefined();
  });

  test('sql query observability env tuning, disabling, and invalid fallbacks', () => {
    process.env.NODE_ENV = 'production';
    process.env.HYPERNEO_SQL_QUERY_OBSERVABILITY = '0';
    expect(getConfig().sqlQueryObservability).toBeUndefined();

    process.env.HYPERNEO_SQL_QUERY_OBSERVABILITY = 'false';
    expect(getConfig().sqlQueryObservability).toBeUndefined();

    process.env.HYPERNEO_SQL_QUERY_OBSERVABILITY = 'on';
    process.env.HYPERNEO_SQL_QUERY_SLOW_THRESHOLD_MS = '100';
    process.env.HYPERNEO_SQL_QUERY_SUMMARY_INTERVAL_MS = '60000';
    process.env.HYPERNEO_SQL_QUERY_MAX_QUERY_GROUPS = '25';
    process.env.HYPERNEO_SQL_QUERY_SUMMARY_LIMIT = '3';
    expect(getConfig().sqlQueryObservability).toEqual({
      slowThresholdMs: 100,
      summaryIntervalMs: 60_000,
      maxQueryGroups: 25,
      summaryQueryLimit: 3,
    });

    process.env.HYPERNEO_SQL_QUERY_SLOW_THRESHOLD_MS = 'not-a-number';
    process.env.HYPERNEO_SQL_QUERY_SUMMARY_INTERVAL_MS = '0';
    expect(getConfig().sqlQueryObservability).toEqual({
      slowThresholdMs: 250,
      summaryIntervalMs: 300_000,
      maxQueryGroups: 25,
      summaryQueryLimit: 3,
    });
  });
});

describe('readConfigFamily', () => {
  let dataDir: string;
  let originalDataDir: string | undefined;

  beforeEach(() => {
    originalDataDir = process.env.HYPERNEO_DATA_DIR;
    dataDir = mkdtempSync(join(tmpdir(), 'hyperneo-config-'));
    process.env.HYPERNEO_DATA_DIR = dataDir;
  });

  afterEach(() => {
    process.env.HYPERNEO_DATA_DIR = originalDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  });

  test('config.json sets SDK startup and stream limits; env still beats it', () => {
    writeFileSync(
      join(dataDir, 'config.json'),
      JSON.stringify({
        sdkAcp: {
          sdkStreamSilenceTimeoutMs: 45_000,
          sdkStartupMaxConcurrent: 2,
        },
      })
    );
    expect(readConfigFamily('sdkAcp', { HYPERNEO_SDK_STARTUP_MAX_CONCURRENT: '7' })).toEqual({
      sdkStartupMaxConcurrent: 7,
      sdkStartInactivityTimeoutMs: 600_000,
      sdkStartupMaxHoldMs: 60_000,
      sdkStreamSilenceTimeoutMs: 45_000,
      sdkOpenToolStallTimeoutMs: 1_800_000,
    });
  });
});

describe('getConfig logger settings', () => {
  const configModule = join(import.meta.dirname, '../../../../src/config.ts');

  function loggerAfterGetConfig(
    dataDir: string,
    env: Record<string, string>,
    nodeEnvBeforeGetConfig?: string
  ) {
    const child = spawnSync(
      'bun',
      [
        '-e',
        `const { getConfig } = await import(${JSON.stringify(configModule)});
         const { getLoggerConfig } = await import('@hyperneo/shared');
         ${nodeEnvBeforeGetConfig ? `process.env.NODE_ENV = ${JSON.stringify(nodeEnvBeforeGetConfig)};` : ''}
         getConfig();
         const { level, filter, excludeFilter } = getLoggerConfig();
         console.log(JSON.stringify({ level, filter, excludeFilter }));`,
      ],
      {
        encoding: 'utf8',
        timeout: 20_000,
        env: {
          PATH: process.env.PATH,
          HOME: dataDir,
          HYPERNEO_DATA_DIR: dataDir,
          ...env,
        },
      }
    );
    expect(child.status).toBe(0);
    return JSON.parse(child.stdout.trim().split('\n').at(-1) ?? '');
  }

  test('config.json sets the log level and filter; env still beats the file', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'hyperneo-config-logger-'));
    try {
      writeFileSync(
        join(dataDir, 'config.json'),
        JSON.stringify({ logging: { logLevel: 'debug', logFilter: 'hyperneo:*,-hyperneo:noisy' } })
      );
      expect(loggerAfterGetConfig(dataDir, { NODE_ENV: 'test' })).toEqual({
        level: LogLevel.DEBUG,
        filter: ['hyperneo:*'],
        excludeFilter: ['hyperneo:noisy'],
      });
      expect(
        loggerAfterGetConfig(dataDir, { NODE_ENV: 'test', LOG_LEVEL: 'error', LOG_FILTER: 'a' })
      ).toEqual({
        level: LogLevel.ERROR,
        filter: ['a'],
        excludeFilter: [],
      });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('without settings getConfig keeps the level the logger started with', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'hyperneo-config-logger-'));
    try {
      expect(loggerAfterGetConfig(dataDir, { NODE_ENV: 'test' })).toEqual({
        level: LogLevel.SILENT,
        filter: ['*'],
        excludeFilter: [],
      });
      expect(loggerAfterGetConfig(dataDir, {}, 'production')).toEqual({
        level: LogLevel.INFO,
        filter: ['*'],
        excludeFilter: [],
      });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('getDeliveryConfig', () => {
  test('rejects invalid queue limits', () => {
    for (const raw of [
      '-5',
      '1.5',
      '0',
      'abc',
      '1000000oops',
      undefined,
      '9'.repeat(400),
      '100000000000000000000',
    ]) {
      expect(
        getDeliveryConfig({ HYPERNEO_MESSAGE_DELIVERY_MAX_CONCURRENT: raw }).deliveryPolicy
          .messageDeliveryMaxConcurrent
      ).toBe(64);
    }
  });
});

describe('loadExtensionSchemas', () => {
  test('knows the Space adapter traits with Space off, for work on another daemon', async () => {
    const previous = process.env.HYPERNEO_SPACE;
    process.env.HYPERNEO_SPACE = '';
    registerWorkAdapter('space', {});
    try {
      expect(await loadExtensionSchemas()).toEqual([]);
      expect(workAdapterTraits('space')).toMatchObject({ directInput: true, reportTool: true });
    } finally {
      if (previous === undefined) delete process.env.HYPERNEO_SPACE;
      else process.env.HYPERNEO_SPACE = previous;
    }
  });
});
