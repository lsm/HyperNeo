import { describe, expect, it } from 'bun:test';
import {
  DAEMON_CONFIG_KEY_CATALOG,
  DEFAULT_DAEMON_CONFIG,
  resolveDaemonConfig,
  type DaemonConfigKeyEntry,
} from '../../src/types/daemon-config.ts';

const EXPECTED_ENV_BY_FAMILY: Record<string, string[]> = {
  deliveryTiming: [
    'HYPERNEO_DELIVERY_CONSUMPTION_TIMEOUT_MS',
    'HYPERNEO_DELIVERY_COORDINATION_ACQUIRE_TIMEOUT_MS',
    'HYPERNEO_OPERATION_LOCK_ACQUIRE_TIMEOUT_MS',
    'HYPERNEO_OPERATION_LOCK_LEAK_CEILING_MS',
    'HYPERNEO_INTERRUPT_CONTROL_TIMEOUT_MS',
    'HYPERNEO_HUMAN_SEND_SILENCE_MS',
  ],
  deliveryPolicy: [
    'HYPERNEO_MESSAGE_DELIVERY_MAX_RETRIES',
    'HYPERNEO_MESSAGE_DELIVERY_MAX_CONCURRENT',
    'HYPERNEO_JOB_QUEUE_MAX_CONCURRENT',
  ],
  sdkAcp: [
    'HYPERNEO_SDK_STARTUP_MAX_CONCURRENT',
    'HYPERNEO_SDK_START_INACTIVITY_TIMEOUT_MS',
    'HYPERNEO_SDK_STARTUP_MAX_HOLD_MS',
    'HYPERNEO_SDK_STREAM_SILENCE_TIMEOUT_MS',
    'HYPERNEO_SDK_OPEN_TOOL_STALL_TIMEOUT_MS',
  ],
  providersMisc: [
    'HYPERNEO_PROVIDER_MAX_RETRIES',
    'HYPERNEO_PROVIDER_RETRY_BASE_DELAY_MS',
    'HYPERNEO_TASK_NOTIFICATION_REQUERY_BASE_DELAY_MS',
    'HYPERNEO_FILE_INDEX_POLL_MS',
  ],
  spaceEvents: [
    'HYPERNEO_EXTERNAL_EVENT_DIGEST_IDLE_DEBOUNCE_MS',
    'HYPERNEO_EXTERNAL_EVENT_DIGEST_COUNT_CAP',
    'HYPERNEO_EXTERNAL_EVENT_DIGEST_SAFETY_MS',
    'HYPERNEO_EXTERNAL_EVENT_RENDER_DRAIN_MS',
  ],
  startup: [
    'HYPERNEO_MAX_SUBSCRIPTIONS_PER_CLIENT',
    'HYPERNEO_DISABLE_WORKTREES',
    'HYPERNEO_DISABLE_GOAL_PROCESSING',
    'HYPERNEO_LOG_MAX_BYTES',
    'HYPERNEO_LOG_RETAINED_FILES',
    'HYPERNEO_LOG_MAX_PENDING_BYTES',
    'HYPERNEO_SQL_QUERY_OBSERVABILITY',
    'HYPERNEO_SQL_QUERY_SLOW_THRESHOLD_MS',
    'HYPERNEO_SQL_QUERY_SUMMARY_INTERVAL_MS',
    'HYPERNEO_SQL_QUERY_MAX_QUERY_GROUPS',
    'HYPERNEO_SQL_QUERY_SUMMARY_LIMIT',
  ],
  server: [
    'HYPERNEO_PORT',
    'HOST',
    'HYPERNEO_PUBLIC_URL',
    'PUBLIC_URL',
    'HYPERNEO_SPEECH_URL',
    'MAX_SESSIONS',
    'GITHUB_DEFAULT_FILTER',
  ],
  paths: [
    'HYPERNEO_DATA_DIR',
    'DB_PATH',
    'HYPERNEO_WORKSPACE_PATH',
    'HYPERNEO_WORKSPACE_ROOT',
    'COPILOT_CLI_PATH',
    'CODEX_CLI_PATH',
    'HYPERNEO_CLAUDE_DESKTOP_MODS_CONNECTION_FILE',
  ],
  logging: ['HYPERNEO_LOG_FILE', 'LOG_LEVEL', 'LOG_FILTER'],
  models: [
    'DEFAULT_MODEL',
    'MAX_TOKENS',
    'TEMPERATURE',
    'DEFAULT_PROVIDER',
    'HYPERNEO_PROVIDER_MODEL_ALLOWLISTS',
    'OPENROUTER_ALLOWED_MODELS',
    'OPENROUTER_MODEL_ALLOWLIST',
  ],
  providers: [
    'KIMI_REGION',
    'KIMI_BASE_URL',
    'OLLAMA_BASE_URL',
    'OLLAMA_CLOUD_BASE_URL',
    'OPENCODE_MODELS_URL',
    'GITHUB_API_URL',
    'GITHUB_COPILOT_CLIENT_ID',
    'COPILOT_BUFFER_EXHAUSTION_THRESHOLD',
  ],
  flags: [
    'HYPERNEO_WORKFLOW_CONNECTORS',
    'HYPERNEO_PAIRING_V2',
    'HYPERNEO_SPACE',
    'HYPERNEO_CLAUDE_DESKTOP_MODS',
    'HYPERNEO_USE_DEV_PROXY',
    'HYPERNEO_LAG_PROFILE',
    'HYPERNEO_NATIVE_LAG_PROFILE',
    'HYPERNEO_DISABLE_EVENT_LOOP_WATCHDOG',
  ],
};

const EXPECTED_RESTART_KEYS = [
  'messageDeliveryMaxConcurrent',
  'jobQueueMaxConcurrent',
  'maxSubscriptionsPerClient',
  'disableWorktrees',
  'disableGoalProcessing',
  'logMaxBytes',
  'logRetainedFiles',
  'logMaxPendingBytes',
  'sqlQueryObservability',
  'sqlQuerySlowThresholdMs',
  'sqlQuerySummaryIntervalMs',
  'sqlQueryMaxQueryGroups',
  'sqlQuerySummaryLimit',
  'port',
  'host',
  'publicUrl',
  'legacyPublicUrl',
  'speechUrl',
  'maxSessions',
  'githubDefaultFilter',
  'dataDir',
  'dbPath',
  'workspacePath',
  'workspaceRoot',
  'copilotCliPath',
  'codexCliPath',
  'claudeDesktopModsConnectionFile',
  'logFile',
  'logLevel',
  'logFilter',
  'defaultModel',
  'maxTokens',
  'temperature',
  'defaultProvider',
  'providerModelAllowlists',
  'openrouterAllowedModels',
  'openrouterModelAllowlist',
  'kimiRegion',
  'kimiBaseUrl',
  'ollamaBaseUrl',
  'ollamaCloudBaseUrl',
  'opencodeModelsUrl',
  'githubApiUrl',
  'githubCopilotClientId',
  'copilotBufferExhaustionThreshold',
  'sdkStartupMaxHoldMs',
  'pairingV2',
  'space',
  'claudeDesktopMods',
  'useDevProxy',
  'lagProfile',
  'nativeLagProfile',
  'disableEventLoopWatchdog',
  'workflowConnectors',
];

function entryByKey(key: string): DaemonConfigKeyEntry {
  const entry = DAEMON_CONFIG_KEY_CATALOG.find((e) => e.key === key);
  if (!entry) throw new Error(`missing catalog entry for ${key}`);
  return entry;
}

describe('DAEMON_CONFIG_KEY_CATALOG', () => {
  it('covers every family with the measured key count', () => {
    const counts: Record<string, number> = {};
    for (const entry of DAEMON_CONFIG_KEY_CATALOG)
      counts[entry.family] = (counts[entry.family] ?? 0) + 1;
    expect(counts).toEqual({
      deliveryTiming: 6,
      deliveryPolicy: 3,
      sdkAcp: 5,
      providersMisc: 4,
      spaceEvents: 4,
      startup: 11,
      server: 7,
      paths: 7,
      logging: 3,
      models: 7,
      providers: 8,
      flags: 8,
    });
    expect(DAEMON_CONFIG_KEY_CATALOG).toHaveLength(73);
  });

  it('has globally unique keys and legacy env names', () => {
    const keys = DAEMON_CONFIG_KEY_CATALOG.map((e) => e.key);
    const envs = DAEMON_CONFIG_KEY_CATALOG.map((e) => e.legacyEnvName);
    expect(new Set(keys).size).toBe(keys.length);
    expect(new Set(envs).size).toBe(envs.length);
    for (const env of envs) expect(env).toMatch(/^[A-Z][A-Z0-9_]+$/);
  });

  it('carries each key historical legacy env name in family order', () => {
    for (const [family, expected] of Object.entries(EXPECTED_ENV_BY_FAMILY)) {
      const envs = DAEMON_CONFIG_KEY_CATALOG.filter((e) => e.family === family).map(
        (e) => e.legacyEnvName
      );
      expect(envs).toEqual(expected);
    }
  });

  it('marks exactly the restart-scoped keys', () => {
    const restartKeys = DAEMON_CONFIG_KEY_CATALOG.filter((e) => e.appliesAt === 'restart')
      .map((e) => e.key)
      .sort();
    expect(restartKeys).toEqual([...EXPECTED_RESTART_KEYS].sort());
  });

  it('keeps measured defaults and ranges', () => {
    expect(entryByKey('messageDeliveryMaxRetries')).toMatchObject({
      type: 'int',
      default: 8,
      min: 1,
      appliesAt: 'live',
    });
    expect(entryByKey('providerMaxRetries')).toMatchObject({ default: 3, min: 0 });
    expect(entryByKey('logRetainedFiles')).toMatchObject({ default: 5, min: 1, max: 1000 });
    expect(entryByKey('sqlQueryObservability')).toMatchObject({
      type: 'boolean',
      default: true,
      appliesAt: 'restart',
    });
    expect(entryByKey('externalEventDigestCountCap')).toMatchObject({ default: 50 });
  });
});

describe('DEFAULT_DAEMON_CONFIG', () => {
  it('derives a fully populated config from the catalog', () => {
    expect(DEFAULT_DAEMON_CONFIG.deliveryPolicy).toEqual({
      messageDeliveryMaxRetries: 8,
      messageDeliveryMaxConcurrent: 64,
      jobQueueMaxConcurrent: 5,
    });
    expect(DEFAULT_DAEMON_CONFIG.flags).toEqual({
      pairingV2: false,
      space: false,
      claudeDesktopMods: false,
      useDevProxy: false,
      lagProfile: false,
      nativeLagProfile: false,
      disableEventLoopWatchdog: false,
      workflowConnectors: true,
    });
    for (const entry of DAEMON_CONFIG_KEY_CATALOG) {
      const family = DEFAULT_DAEMON_CONFIG[entry.family] as Record<string, unknown>;
      expect(family[entry.key]).toBe(entry.default);
    }
  });

  it('resolves absent stored config to defaults', () => {
    expect(resolveDaemonConfig(undefined)).toEqual(DEFAULT_DAEMON_CONFIG);
    expect(resolveDaemonConfig({})).toEqual(DEFAULT_DAEMON_CONFIG);
  });
});

describe('resolveDaemonConfig', () => {
  it('merges stored values over defaults without cross-family leakage', () => {
    const resolved = resolveDaemonConfig({ deliveryPolicy: { messageDeliveryMaxRetries: 3 } });
    expect(resolved.deliveryPolicy?.messageDeliveryMaxRetries).toBe(3);
    expect(resolved.deliveryPolicy?.jobQueueMaxConcurrent).toBe(5);
    expect(resolved.deliveryTiming?.interruptControlTimeoutMs).toBe(2000);
  });

  it('coerces digit-only strings, rejects exotic string forms, and truncates fractions', () => {
    const resolved = resolveDaemonConfig({
      deliveryTiming: {
        interruptControlTimeoutMs: '2500' as unknown as number,
        operationLockAcquireTimeoutMs: 7.9,
        deliveryConsumptionTimeoutMs: '1e3' as unknown as number,
        operationLockLeakCeilingMs: '-5' as unknown as number,
      },
    });
    expect(resolved.deliveryTiming?.interruptControlTimeoutMs).toBe(2500);
    expect(resolved.deliveryTiming?.operationLockAcquireTimeoutMs).toBe(7);
    expect(resolved.deliveryTiming?.deliveryConsumptionTimeoutMs).toBe(30000);
    expect(resolved.deliveryTiming?.operationLockLeakCeilingMs).toBe(900000);
  });

  it('falls back to defaults for non-positive values on positive-only keys', () => {
    const resolved = resolveDaemonConfig({
      deliveryPolicy: { messageDeliveryMaxRetries: 0 },
      sdkAcp: { sdkStartInactivityTimeoutMs: -500 },
      deliveryTiming: { interruptControlTimeoutMs: 0.9 },
    });
    expect(resolved.deliveryPolicy?.messageDeliveryMaxRetries).toBe(8);
    expect(resolved.sdkAcp?.sdkStartInactivityTimeoutMs).toBe(600000);
    expect(resolved.deliveryTiming?.interruptControlTimeoutMs).toBe(2000);
  });

  it('falls back to defaults below min, caps at max, and keeps valid zeros', () => {
    const resolved = resolveDaemonConfig({
      providersMisc: {
        providerMaxRetries: -3,
        providerRetryBaseDelayMs: 0,
      },
      startup: { logRetainedFiles: 5000 },
    });
    expect(resolved.providersMisc?.providerMaxRetries).toBe(3);
    expect(resolved.providersMisc?.providerRetryBaseDelayMs).toBe(0);
    expect(resolved.startup?.logRetainedFiles).toBe(1000);
  });

  it('rejects a port above 65535 instead of capping it', () => {
    expect(resolveDaemonConfig({ server: { port: 70000 } }).server?.port).toBe(9283);
  });

  it('rejects unsafe integer values', () => {
    const resolved = resolveDaemonConfig({
      startup: {
        sqlQuerySummaryIntervalMs: '9007199254740993' as unknown as number,
        maxSubscriptionsPerClient: Number.MAX_VALUE,
      },
    });
    expect(resolved.startup?.sqlQuerySummaryIntervalMs).toBe(300000);
    expect(resolved.startup?.maxSubscriptionsPerClient).toBe(128);
  });

  it('falls back to defaults on invalid stored values', () => {
    const resolved = resolveDaemonConfig({
      deliveryTiming: { interruptControlTimeoutMs: 'abc' as unknown as number },
      sdkAcp: { sdkStartInactivityTimeoutMs: Number.NaN },
    });
    expect(resolved.deliveryTiming?.interruptControlTimeoutMs).toBe(2000);
    expect(resolved.sdkAcp?.sdkStartInactivityTimeoutMs).toBe(600000);
  });

  it('coerces booleans including 1/0 and string forms', () => {
    const on = resolveDaemonConfig({
      startup: {
        disableWorktrees: 1 as unknown as boolean,
        sqlQueryObservability: 'false' as unknown as boolean,
      },
    });
    expect(on.startup?.disableWorktrees).toBe(true);
    expect(on.startup?.sqlQueryObservability).toBe(false);
    const off = resolveDaemonConfig({
      startup: { disableWorktrees: 0 as unknown as boolean },
    });
    expect(off.startup?.disableWorktrees).toBe(false);
    const invalid = resolveDaemonConfig({
      flags: { workflowConnectors: 'nope' as unknown as boolean },
    });
    expect(invalid.flags?.workflowConnectors).toBe(true);
  });

  it('applies each boolean key legacy string semantics', () => {
    const perKey = resolveDaemonConfig({
      flags: { workflowConnectors: 'off' as unknown as boolean },
      startup: {
        sqlQueryObservability: 'no' as unknown as boolean,
        disableWorktrees: 'true' as unknown as boolean,
      },
    });
    expect(perKey.flags?.workflowConnectors).toBe(true);
    expect(perKey.startup?.sqlQueryObservability).toBe(true);
    expect(perKey.startup?.disableWorktrees).toBe(false);
    const recognizedFalse = resolveDaemonConfig({
      flags: { workflowConnectors: '0' as unknown as boolean },
      startup: { sqlQueryObservability: 'off' as unknown as boolean },
    });
    expect(recognizedFalse.flags?.workflowConnectors).toBe(false);
    expect(recognizedFalse.startup?.sqlQueryObservability).toBe(false);
    const exactMatch = resolveDaemonConfig({
      flags: { workflowConnectors: ' 0 ' as unknown as boolean },
      startup: { sqlQueryObservability: ' OFF ' as unknown as boolean },
    });
    expect(exactMatch.flags?.workflowConnectors).toBe(true);
    expect(exactMatch.startup?.sqlQueryObservability).toBe(false);
  });
});

describe('daemon environment settings', () => {
  it('leaves runtime paths unset and keeps the loopback and model defaults', () => {
    expect(DEFAULT_DAEMON_CONFIG.paths?.workspacePath).toBeUndefined();
    expect(DEFAULT_DAEMON_CONFIG.server).toMatchObject({
      host: '127.0.0.1',
      port: 9283,
      maxSessions: 10,
    });
    expect(DEFAULT_DAEMON_CONFIG.models).toMatchObject({
      defaultModel: 'default',
      maxTokens: 8192,
      temperature: 1,
    });
    expect(entryByKey('port')).toMatchObject({ min: 0, max: 65535 });
    expect(entryByKey('copilotBufferExhaustionThreshold')).toMatchObject({
      type: 'float',
      default: 0.95,
      min: 0,
      max: 1,
    });
  });

  it('keeps decimal values and string overrides without conflating aliases', () => {
    const result = resolveDaemonConfig({
      server: {
        host: ' ',
        publicUrl: 'https://primary.example',
        legacyPublicUrl: 'https://fallback.example',
      },
      logging: { logFile: '0' },
      models: { temperature: '0.25' as unknown as number },
      providers: { copilotBufferExhaustionThreshold: 0.8 },
    });
    expect(result.server).toMatchObject({
      host: '127.0.0.1',
      publicUrl: 'https://primary.example',
      legacyPublicUrl: 'https://fallback.example',
    });
    expect(result.logging?.logFile).toBe('0');
    expect(result.models?.temperature).toBe(0.25);
    expect(result.providers?.copilotBufferExhaustionThreshold).toBe(0.8);
    expect(resolveDaemonConfig({ models: { temperature: 0 } }).models?.temperature).toBe(0);
    expect(
      resolveDaemonConfig({ providers: { copilotBufferExhaustionThreshold: 1.1 } }).providers
        ?.copilotBufferExhaustionThreshold
    ).toBe(0.95);
  });

  it('preserves legacy temperatures above one', () => {
    const result = resolveDaemonConfig({ models: { temperature: '1.5' as unknown as number } });
    expect(result.models?.temperature).toBe(1.5);
  });

  it('distinguishes on switches from digit switches', () => {
    const result = resolveDaemonConfig({
      flags: {
        space: 'on',
        pairingV2: '1',
        useDevProxy: '1',
        lagProfile: 'on',
      } as unknown as { space: boolean },
    });
    expect(result.flags).toMatchObject({
      space: true,
      pairingV2: false,
      useDevProxy: true,
      lagProfile: false,
    });
  });
});
