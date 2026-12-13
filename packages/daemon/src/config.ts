import { basename, dirname, join, resolve } from 'node:path';
import type { SQLiteQueryObservabilityOptions } from './storage/sqlite-query-observability.ts';
import { getDataDir } from './lib/data-dir.ts';
import {
  configFilePath,
  loadDaemonConfig,
  readConfigText,
  type ConfigFileRead,
} from './lib/config-file.ts';
import { Logger } from './lib/logger.ts';
import { DAEMON_CONFIG_KEY_CATALOG, type DaemonBehaviorConfig } from '@hyperneo/shared';

import { discoverCredentials, usesHumanLogin } from './lib/credential-discovery.ts';

if (usesHumanLogin()) discoverCredentials();

export interface Config {
  port: number;
  host: string;
  dbPath: string;
  anthropicApiKey?: string;
  claudeCodeOAuthToken?: string;
  anthropicAuthToken?: string;
  defaultModel: string;
  maxTokens: number;
  temperature: number;
  maxSessions: number;
  maxSubscriptionsPerClient: number;
  nodeEnv: string;
  workspaceRoot?: string;
  disableWorktrees?: boolean;
  disableGoalProcessing?: boolean;
  githubWebhookSecret?: string;
  githubDefaultFilter?: string;
  structuredLogFilePath?: string;
  structuredLogMaxBytes: number;
  structuredLogRetainedFiles: number;
  structuredLogMaxPendingBytes: number;
  sqlQueryObservability?: SQLiteQueryObservabilityOptions;
}

export interface ConfigOverrides {
  port?: number;
  host?: string;
  dbPath?: string;
  workspaceRoot?: string;
  structuredLogFilePath?: string | null;
  structuredLogMaxBytes?: number;
  structuredLogRetainedFiles?: number;
  structuredLogMaxPendingBytes?: number;
}

const logger = new Logger('config');
const CONFIG_FILE_KEYS = new Set([
  'server.port',
  'server.host',
  'server.maxSessions',
  'logging.logFile',
  'models.defaultModel',
  'models.maxTokens',
  'models.temperature',
  'startup.maxSubscriptionsPerClient',
  'startup.disableWorktrees',
  'startup.logMaxBytes',
  'startup.logRetainedFiles',
  'startup.logMaxPendingBytes',
  'startup.sqlQueryObservability',
  'startup.sqlQuerySlowThresholdMs',
  'startup.sqlQuerySummaryIntervalMs',
  'startup.sqlQueryMaxQueryGroups',
  'startup.sqlQuerySummaryLimit',
  'sdkAcp.sdkStartupMaxConcurrent',
  'sdkAcp.sdkStartInactivityTimeoutMs',
  'sdkAcp.sdkStartupMaxHoldMs',
  'sdkAcp.sdkStreamSilenceTimeoutMs',
  'sdkAcp.sdkOpenToolStallTimeoutMs',
]);
const CONFIG_FILE_CATALOG = DAEMON_CONFIG_KEY_CATALOG.filter((entry) =>
  CONFIG_FILE_KEYS.has(`${entry.family}.${entry.key}`)
);
let configNoticesPublished = false;
const configFileReads = new Map<string, ConfigFileRead>();

function readConfigFileOnce(path: string): ConfigFileRead {
  let read = configFileReads.get(path);
  if (read === undefined) {
    read = readConfigText(path);
    configFileReads.set(path, read);
  }
  return read;
}

function publishConfigNotices(notices: { warnings: string[]; overrides: string[] }): void {
  if (configNoticesPublished) return;
  configNoticesPublished = true;
  for (const warning of notices.warnings) logger.warn(warning);
  for (const line of notices.overrides) logger.warn(line);
}

export function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  if (!/^[0-9]+$/.test(raw.trim())) return fallback;
  const parsed = parseInt(raw, 10);
  return parsed > 0 && Number.isSafeInteger(parsed) ? parsed : fallback;
}

function positiveOverride(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function resolveDaemonSettings(environment: Record<string, string | undefined>) {
  return loadDaemonConfig(
    configFilePath(getDataDir()),
    environment,
    CONFIG_FILE_CATALOG,
    readConfigFileOnce,
    publishConfigNotices
  );
}

export function getSdkAcpConfig(
  environment: Record<string, string | undefined> = process.env
): Required<NonNullable<DaemonBehaviorConfig['sdkAcp']>> {
  return resolveDaemonSettings(environment).config.sdkAcp as Required<
    NonNullable<DaemonBehaviorConfig['sdkAcp']>
  >;
}

export function getConfig(overrides?: ConfigOverrides): Config {
  const environment = process.env;
  const nodeEnv = environment.NODE_ENV || 'development';
  const { config: resolved, sourceOf } = resolveDaemonSettings(environment);
  const { server, logging, models, startup } = resolved as Required<typeof resolved>;
  const s = startup as Required<typeof startup>;

  const defaultDbPath = join(getDataDir(), 'data', 'daemon.db');
  const normalizedLogPath = logging.logFile?.trim();
  const resolvedDbPath = overrides?.dbPath ?? (environment.DB_PATH || defaultDbPath);
  const isMemoryDb = resolvedDbPath === ':memory:';
  const absoluteDbPath = isMemoryDb ? resolvedDbPath : resolve(resolvedDbPath);
  const customDbIsolatable = absoluteDbPath !== defaultDbPath && dirname(absoluteDbPath) !== '.';
  const dbLogComponent = (customDbIsolatable && basename(absoluteDbPath)) || 'daemon';
  const defaultLogPath =
    nodeEnv === 'test'
      ? undefined
      : customDbIsolatable
        ? join(dirname(absoluteDbPath), 'logs', `${dbLogComponent}.jsonl`)
        : join(getDataDir(), 'logs', 'daemon.jsonl');
  const structuredLogFilePath =
    overrides?.structuredLogFilePath === null
      ? undefined
      : (overrides?.structuredLogFilePath ??
        (normalizedLogPath === '0' || normalizedLogPath?.toLowerCase() === 'off'
          ? undefined
          : normalizedLogPath || defaultLogPath));
  const sqlQueryObservabilityEnabled =
    sourceOf['startup.sqlQueryObservability'] === 'default'
      ? nodeEnv !== 'test'
      : s.sqlQueryObservability;

  return {
    port: overrides?.port ?? (server.port as number),
    host: overrides?.host ?? (server.host as string),
    dbPath: resolvedDbPath,
    anthropicApiKey: environment.ANTHROPIC_API_KEY,
    claudeCodeOAuthToken: environment.CLAUDE_CODE_OAUTH_TOKEN,
    anthropicAuthToken: environment.ANTHROPIC_AUTH_TOKEN,
    defaultModel: models.defaultModel as string,
    maxTokens: models.maxTokens as number,
    temperature: models.temperature as number,
    maxSessions: server.maxSessions as number,
    maxSubscriptionsPerClient: s.maxSubscriptionsPerClient,
    nodeEnv,
    workspaceRoot:
      overrides?.workspaceRoot ??
      environment.HYPERNEO_WORKSPACE_PATH ??
      environment.HYPERNEO_WORKSPACE_ROOT,
    disableWorktrees: s.disableWorktrees,
    disableGoalProcessing: environment.HYPERNEO_DISABLE_GOAL_PROCESSING === '1',
    githubWebhookSecret: environment.GITHUB_WEBHOOK_SECRET,
    githubDefaultFilter: environment.GITHUB_DEFAULT_FILTER,
    structuredLogFilePath,
    structuredLogMaxBytes: positiveOverride(overrides?.structuredLogMaxBytes, s.logMaxBytes),
    structuredLogRetainedFiles: Math.min(
      positiveOverride(overrides?.structuredLogRetainedFiles, s.logRetainedFiles),
      1_000
    ),
    structuredLogMaxPendingBytes: positiveOverride(
      overrides?.structuredLogMaxPendingBytes,
      s.logMaxPendingBytes
    ),
    ...(sqlQueryObservabilityEnabled
      ? {
          sqlQueryObservability: {
            slowThresholdMs: s.sqlQuerySlowThresholdMs,
            summaryIntervalMs: s.sqlQuerySummaryIntervalMs,
            maxQueryGroups: s.sqlQueryMaxQueryGroups,
            summaryQueryLimit: s.sqlQuerySummaryLimit,
          } satisfies SQLiteQueryObservabilityOptions,
        }
      : {}),
  };
}
