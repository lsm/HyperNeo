export type DaemonConfigKeyType = 'int' | 'boolean' | 'string' | 'float';

export type DaemonConfigAppliesAt = 'live' | 'restart';

export type DaemonConfigFamily =
  | 'deliveryTiming'
  | 'deliveryPolicy'
  | 'sdkAcp'
  | 'providersMisc'
  | 'spaceEvents'
  | 'startup'
  | 'flags'
  | 'server'
  | 'paths'
  | 'logging'
  | 'models'
  | 'providers';

export interface DaemonConfigKeyEntry {
  key: string;
  family: DaemonConfigFamily;
  type: DaemonConfigKeyType;
  default: number | boolean | string | undefined;
  min?: number;
  max?: number;
  appliesAt: DaemonConfigAppliesAt;
  description: string;
  legacyEnvName: string;
}

export interface DaemonBehaviorConfig {
  deliveryTiming?: {
    deliveryConsumptionTimeoutMs?: number;
    deliveryCoordinationAcquireTimeoutMs?: number;
    operationLockAcquireTimeoutMs?: number;
    operationLockLeakCeilingMs?: number;
    interruptControlTimeoutMs?: number;
    humanSendSilenceMs?: number;
  };
  deliveryPolicy?: {
    messageDeliveryMaxRetries?: number;
    messageDeliveryMaxConcurrent?: number;
    jobQueueMaxConcurrent?: number;
  };
  sdkAcp?: {
    sdkStartupMaxConcurrent?: number;
    sdkStartInactivityTimeoutMs?: number;
    sdkStartupMaxHoldMs?: number;
    sdkStreamSilenceTimeoutMs?: number;
    sdkOpenToolStallTimeoutMs?: number;
  };
  providersMisc?: {
    providerMaxRetries?: number;
    providerRetryBaseDelayMs?: number;
    taskNotificationRequeryBaseDelayMs?: number;
    fileIndexPollMs?: number;
  };
  spaceEvents?: {
    externalEventDigestIdleDebounceMs?: number;
    externalEventDigestCountCap?: number;
    externalEventDigestSafetyMs?: number;
    externalEventRenderDrainMs?: number;
  };
  startup?: {
    maxSubscriptionsPerClient?: number;
    disableWorktrees?: boolean;
    disableGoalProcessing?: boolean;
    logMaxBytes?: number;
    logRetainedFiles?: number;
    logMaxPendingBytes?: number;
    sqlQueryObservability?: boolean;
    sqlQuerySlowThresholdMs?: number;
    sqlQuerySummaryIntervalMs?: number;
    sqlQueryMaxQueryGroups?: number;
    sqlQuerySummaryLimit?: number;
  };
  server?: {
    port?: number;
    host?: string;
    publicUrl?: string;
    legacyPublicUrl?: string;
    speechUrl?: string;
    maxSessions?: number;
    githubDefaultFilter?: string;
  };
  paths?: {
    dataDir?: string;
    dbPath?: string;
    workspacePath?: string;
    workspaceRoot?: string;
    copilotCliPath?: string;
    codexCliPath?: string;
    claudeDesktopModsConnectionFile?: string;
  };
  logging?: {
    logFile?: string;
    logLevel?: string;
    logFilter?: string;
  };
  models?: {
    defaultModel?: string;
    maxTokens?: number;
    temperature?: number;
    defaultProvider?: string;
    providerModelAllowlists?: string;
    openrouterAllowedModels?: string;
    openrouterModelAllowlist?: string;
  };
  providers?: {
    kimiRegion?: string;
    kimiBaseUrl?: string;
    ollamaBaseUrl?: string;
    ollamaCloudBaseUrl?: string;
    opencodeModelsUrl?: string;
    githubApiUrl?: string;
    githubCopilotClientId?: string;
    copilotBufferExhaustionThreshold?: number;
  };
  flags?: {
    workflowConnectors?: boolean;
    pairingV2?: boolean;
    space?: boolean;
    claudeDesktopMods?: boolean;
    useDevProxy?: boolean;
    lagProfile?: boolean;
    nativeLagProfile?: boolean;
    disableEventLoopWatchdog?: boolean;
  };
}

type FamilyRows = {
  [F in DaemonConfigFamily]-?: {
    [K in keyof NonNullable<DaemonBehaviorConfig[F]>]-?: readonly [
      DaemonConfigKeyEntry['default'],
      string,
      string?,
    ];
  };
};

const FAMILY_ROWS: FamilyRows = {
  deliveryTiming: {
    deliveryConsumptionTimeoutMs: [30_000, 'ms to wait for SDK consumption of a delivery'],
    deliveryCoordinationAcquireTimeoutMs: [8_000, 'timeout to acquire delivery coordination'],
    operationLockAcquireTimeoutMs: [8_000, 'timeout acquiring the session operation lock'],
    operationLockLeakCeilingMs: [900_000, 'age at which a held operation lock counts as leaked'],
    interruptControlTimeoutMs: [2_000, 'timeout for the interrupt control handshake'],
    humanSendSilenceMs: [60_000, 'silence before human send recovery'],
  },
  deliveryPolicy: {
    messageDeliveryMaxRetries: [8, 'max delivery attempts before failing a turn'],
    messageDeliveryMaxConcurrent: [64, 'max concurrently settled message deliveries'],
    jobQueueMaxConcurrent: [5, 'max concurrently running background jobs'],
  },
  sdkAcp: {
    sdkStartupMaxConcurrent: [3, 'max concurrent SDK subprocess startups'],
    sdkStartInactivityTimeoutMs: [600_000, 'inactivity backstop while awaiting SDK start'],
    sdkStartupMaxHoldMs: [60_000, 'maximum SDK startup gate hold time'],
    sdkStreamSilenceTimeoutMs: [180_000, 'SDK stream silence timeout'],
    sdkOpenToolStallTimeoutMs: [1_800_000, 'stall timeout while a tool is open'],
  },
  providersMisc: {
    providerMaxRetries: [3, 'max retries for failed provider queries'],
    providerRetryBaseDelayMs: [2_000, 'base delay for provider retry backoff'],
    taskNotificationRequeryBaseDelayMs: [500, 'base delay for task-notification requery backoff'],
    fileIndexPollMs: [60_000, 'poll interval for the workspace file index'],
  },
  spaceEvents: {
    externalEventDigestIdleDebounceMs: [30_000, 'idle debounce before digest pulls'],
    externalEventDigestCountCap: [50, 'pending event count that forces a digest pull'],
    externalEventDigestSafetyMs: [300_000, 'safety timer that forces a digest pull'],
    externalEventRenderDrainMs: [30_000, 'shutdown drain window for pending digest renders'],
  },
  startup: {
    maxSubscriptionsPerClient: [128, 'max MessageHub subscriptions per client'],
    disableWorktrees: [false, 'disable worktree session isolation'],
    disableGoalProcessing: [false, 'disable Space goal processing'],
    logMaxBytes: [10_485_760, 'max size of one structured log file'],
    logRetainedFiles: [5, 'retained structured log files before rotation'],
    logMaxPendingBytes: [2_097_152, 'max in-memory bytes for pending log writes'],
    sqlQueryObservability: [true, 'enable SQL query observability logging'],
    sqlQuerySlowThresholdMs: [250, 'slow-query threshold for SQL observability'],
    sqlQuerySummaryIntervalMs: [300_000, 'interval for SQL query summary logs'],
    sqlQueryMaxQueryGroups: [500, 'max tracked query groups in SQL summaries'],
    sqlQuerySummaryLimit: [10, 'row limit for SQL query summary logs'],
  },
  server: {
    port: [9283, 'HTTP and WebSocket port'],
    host: ['127.0.0.1', 'bind address', 'HOST'],
    publicUrl: [undefined, 'public origin for clients'],
    legacyPublicUrl: [undefined, 'fallback public origin', 'PUBLIC_URL'],
    speechUrl: [undefined, 'speech service endpoint'],
    maxSessions: [10, 'session limit', 'MAX_SESSIONS'],
    githubDefaultFilter: [undefined, 'default GitHub event filter', 'GITHUB_DEFAULT_FILTER'],
  },
  paths: {
    dataDir: [undefined, 'bootstrap data directory under the user home'],
    dbPath: [undefined, 'SQLite file under the data directory', 'DB_PATH'],
    workspacePath: [undefined, 'user folder, defaults to the home directory'],
    workspaceRoot: [undefined, 'fallback user folder'],
    copilotCliPath: [undefined, 'Copilot executable override', 'COPILOT_CLI_PATH'],
    codexCliPath: [undefined, 'Codex executable override', 'CODEX_CLI_PATH'],
    claudeDesktopModsConnectionFile: [
      undefined,
      'absolute path to the desktop mods connection file',
    ],
  },
  logging: {
    logFile: [undefined, 'structured log path or off'],
    logLevel: [undefined, 'override environment-specific log level', 'LOG_LEVEL'],
    logFilter: [undefined, 'module log filter', 'LOG_FILTER'],
  },
  models: {
    defaultModel: ['default', 'default model ID', 'DEFAULT_MODEL'],
    maxTokens: [8192, 'maximum output tokens', 'MAX_TOKENS'],
    temperature: [1, 'sampling temperature', 'TEMPERATURE'],
    defaultProvider: [undefined, 'preferred provider if available', 'DEFAULT_PROVIDER'],
    providerModelAllowlists: [undefined, 'providers with restricted model lists'],
    openrouterAllowedModels: [undefined, 'allowed OpenRouter models', 'OPENROUTER_ALLOWED_MODELS'],
    openrouterModelAllowlist: [
      undefined,
      'fallback OpenRouter model list',
      'OPENROUTER_MODEL_ALLOWLIST',
    ],
  },
  providers: {
    kimiRegion: ['china', 'Kimi service region', 'KIMI_REGION'],
    kimiBaseUrl: [undefined, 'override region-specific Kimi endpoint', 'KIMI_BASE_URL'],
    ollamaBaseUrl: ['http://localhost:11434', 'local Ollama endpoint', 'OLLAMA_BASE_URL'],
    ollamaCloudBaseUrl: ['https://ollama.com', 'Ollama Cloud endpoint', 'OLLAMA_CLOUD_BASE_URL'],
    opencodeModelsUrl: [
      'https://models.opencode.ai/api.json',
      'OpenCode model catalog',
      'OPENCODE_MODELS_URL',
    ],
    githubApiUrl: [undefined, 'GitHub API endpoint for Copilot', 'GITHUB_API_URL'],
    githubCopilotClientId: [
      'Iv1.b507a08c87ecfe98',
      'Copilot OAuth client ID',
      'GITHUB_COPILOT_CLIENT_ID',
    ],
    copilotBufferExhaustionThreshold: [
      0.95,
      'context buffer warning ratio',
      'COPILOT_BUFFER_EXHAUSTION_THRESHOLD',
    ],
  },
  flags: {
    workflowConnectors: [true, 'enable workflow runtime connectors'],
    pairingV2: [false, 'enable pairing v2'],
    space: [false, 'enable the Space extension'],
    claudeDesktopMods: [false, 'enable the Claude Desktop mods bridge'],
    useDevProxy: [false, 'route Anthropic through the development proxy'],
    lagProfile: [false, 'enable event loop lag profiling'],
    nativeLagProfile: [false, 'enable native lag sampling'],
    disableEventLoopWatchdog: [false, 'disable the event loop watchdog'],
  },
};

const RESTART_FAMILIES = new Set<DaemonConfigFamily>([
  'startup',
  'flags',
  'server',
  'paths',
  'logging',
  'models',
  'providers',
]);

const APPLIES_AT_RESTART = new Set([
  'sdkStartupMaxHoldMs',
  'messageDeliveryMaxConcurrent',
  'jobQueueMaxConcurrent',
]);

const RANGE_OVERRIDES: Record<string, { min?: number; max?: number }> = {
  port: { min: 0, max: 65_535 },
  temperature: { min: 0 },
  copilotBufferExhaustionThreshold: { min: 0, max: 1 },
  providerMaxRetries: { min: 0 },
  providerRetryBaseDelayMs: { min: 0 },
  taskNotificationRequeryBaseDelayMs: { min: 0 },
  logRetainedFiles: { max: 1000 },
};

const CAPPED_AT_MAX = new Set(['logRetainedFiles']);

const PARSE_INT_PREFIX_FAMILIES = new Set<DaemonConfigFamily>(['sdkAcp']);

const BOOLEAN_LEGACY_STRINGS: Record<string, readonly [readonly string[], boolean, boolean?]> = {
  sqlQueryObservability: [['0', 'false', 'off'], false, true],
  pairingV2: [['on'], true],
  space: [['on'], true],
  claudeDesktopMods: [['1'], true],
  useDevProxy: [['1'], true],
  lagProfile: [['1'], true],
  nativeLagProfile: [['1'], true],
  disableEventLoopWatchdog: [['1'], true],
  workflowConnectors: [['0'], false],
  disableWorktrees: [['1'], true],
  disableGoalProcessing: [['1'], true],
};

function legacyEnvNameFor(key: string): string {
  return `HYPERNEO_${key.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`;
}

/** @public */
export const DAEMON_CONFIG_KEY_CATALOG: readonly DaemonConfigKeyEntry[] = Object.entries(
  FAMILY_ROWS
).flatMap(([family, rows]) =>
  Object.entries(rows).map(([key, [defaultValue, description, legacyEnvName]]) => {
    const type: DaemonConfigKeyType =
      typeof defaultValue === 'boolean'
        ? 'boolean'
        : typeof defaultValue !== 'number'
          ? 'string'
          : key === 'temperature' || key === 'copilotBufferExhaustionThreshold'
            ? 'float'
            : 'int';
    const range = RANGE_OVERRIDES[key];
    const min = range?.min ?? (type === 'int' ? 1 : undefined);
    const max = range?.max;
    const isRestart =
      APPLIES_AT_RESTART.has(key) || RESTART_FAMILIES.has(family as DaemonConfigFamily);
    return {
      key,
      family: family as DaemonConfigFamily,
      type,
      default: defaultValue,
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
      appliesAt: isRestart ? 'restart' : 'live',
      description,
      legacyEnvName: legacyEnvName ?? legacyEnvNameFor(key),
    } satisfies DaemonConfigKeyEntry;
  })
);

function parseNumericValue(raw: unknown, entry: DaemonConfigKeyEntry): number | undefined {
  let parsed: number;
  if (typeof raw === 'number') parsed = raw;
  else if (typeof raw === 'string' && PARSE_INT_PREFIX_FAMILIES.has(entry.family))
    parsed = Number.parseInt(raw, 10);
  else if (
    typeof raw === 'string' &&
    (entry.type === 'float'
      ? /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/
      : /^[0-9]+$/
    ).test(raw.trim())
  )
    parsed = Number(raw.trim());
  else return undefined;
  if (entry.type === 'float') {
    return Number.isFinite(parsed) &&
      parsed >= (entry.min ?? 0) &&
      parsed <= (entry.max ?? Infinity)
      ? parsed
      : undefined;
  }
  let value = Math.trunc(parsed);
  if (!Number.isSafeInteger(value)) return undefined;
  if (value < (entry.min ?? 0)) return undefined;
  if (entry.max === undefined || value <= entry.max) return value;
  return CAPPED_AT_MAX.has(entry.key) ? entry.max : undefined;
}

function parseBooleanValue(raw: unknown, entry: DaemonConfigKeyEntry): boolean | undefined {
  if (typeof raw === 'boolean') return raw;
  if (raw === 1) return true;
  if (raw === 0) return false;
  if (typeof raw === 'string') {
    const legacy = BOOLEAN_LEGACY_STRINGS[entry.key];
    if (legacy) {
      const value = legacy[2] ? raw.trim().toLowerCase() : raw;
      return legacy[0].includes(value) ? legacy[1] : !legacy[1];
    }
    const normalized = raw.trim().toLowerCase();
    if (normalized === '1' || normalized === 'true') return true;
    if (normalized === '0' || normalized === 'false') return false;
  }
  return undefined;
}

export function parseDaemonConfigValue(
  raw: unknown,
  entry: DaemonConfigKeyEntry
): number | boolean | string | undefined {
  if (entry.type === 'string') return typeof raw === 'string' && raw.trim() ? raw : undefined;
  return entry.type === 'boolean' ? parseBooleanValue(raw, entry) : parseNumericValue(raw, entry);
}

/** @public */
export function resolveDaemonConfig(
  stored: Partial<DaemonBehaviorConfig> | undefined
): DaemonBehaviorConfig {
  const resolved: DaemonBehaviorConfig = {};
  for (const entry of DAEMON_CONFIG_KEY_CATALOG) {
    const familyStored = stored?.[entry.family] as Record<string, unknown> | undefined;
    const raw = familyStored?.[entry.key];
    const value = parseDaemonConfigValue(raw, entry) ?? entry.default;
    const familyConfig = (resolved[entry.family] ??= {}) as Record<string, unknown>;
    familyConfig[entry.key] = value;
  }
  return resolved;
}

/** @public */
export const DEFAULT_DAEMON_CONFIG: DaemonBehaviorConfig = resolveDaemonConfig(undefined);
