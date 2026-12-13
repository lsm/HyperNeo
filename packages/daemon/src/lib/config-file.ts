import { readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  DAEMON_CONFIG_KEY_CATALOG,
  type DaemonBehaviorConfig,
  type DaemonConfigKeyEntry,
  parseDaemonConfigValue,
} from '@hyperneo/shared';
import superpipe, { type PipelineAPI } from 'superpipe';
import { getDataDir } from './data-dir.ts';

export type ConfigSource = 'default' | 'file' | 'env';

type RawConfig = Record<string, Record<string, unknown>>;

export interface ParsedConfigText {
  config: RawConfig;
  problems: string[];
}

export interface ResolvedConfig {
  config: DaemonBehaviorConfig;
  sourceOf: Record<string, ConfigSource>;
  warnings: string[];
}

const CONFIG_FILE_NAME = 'config.json';
const CONFIG_FILE_KEYS = new Set([
  'server.port',
  'server.host',
  'server.maxSessions',
  'logging.logFile',
  'logging.logLevel',
  'logging.logFilter',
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
]);
export const CONFIG_FILE_CATALOG = DAEMON_CONFIG_KEY_CATALOG.filter(
  (entry) =>
    entry.family === 'providers' ||
    entry.family === 'sdkAcp' ||
    isDeliverySetting(entry) ||
    entry.family === 'flags' ||
    entry.family === 'spaceEvents' ||
    CONFIG_FILE_KEYS.has(`${entry.family}.${entry.key}`)
);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function entryPath(entry: DaemonConfigKeyEntry): string {
  return `${entry.family}.${entry.key}`;
}

function hasJsonType(raw: unknown, entry: DaemonConfigKeyEntry): boolean {
  if (entry.type === 'int') return Number.isInteger(raw);
  return typeof raw === (entry.type === 'float' ? 'number' : entry.type);
}

export function parseConfigText(
  text: string | undefined,
  catalog: readonly DaemonConfigKeyEntry[] = DAEMON_CONFIG_KEY_CATALOG
): ParsedConfigText {
  if (text === undefined) return { config: {}, problems: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      config: {},
      problems: [`${CONFIG_FILE_NAME} is not valid JSON: ${(error as Error).message}`],
    };
  }
  if (!isPlainObject(parsed)) {
    return {
      config: {},
      problems: [`${CONFIG_FILE_NAME} must hold a JSON object`],
    };
  }
  const known = new Set(catalog.map(entryPath));
  const families = new Set(catalog.map((entry) => entry.family as string));
  const config: RawConfig = {};
  const problems: string[] = [];
  for (const [family, values] of Object.entries(parsed)) {
    if (!families.has(family)) {
      problems.push(`${CONFIG_FILE_NAME}: unsupported section ${family}`);
      continue;
    }
    if (!isPlainObject(values)) {
      problems.push(`${CONFIG_FILE_NAME}: section ${family} must be an object`);
      continue;
    }
    for (const [key, value] of Object.entries(values)) {
      if (!known.has(`${family}.${key}`)) {
        problems.push(`${CONFIG_FILE_NAME}: unsupported key ${family}.${key}`);
        continue;
      }
      (config[family] ??= {})[key] = value;
    }
  }
  return { config, problems };
}

export function envOverlay(
  env: Record<string, string | undefined>,
  catalog: readonly DaemonConfigKeyEntry[] = DAEMON_CONFIG_KEY_CATALOG
): RawConfig {
  const overlay: RawConfig = {};
  for (const entry of catalog) {
    const raw = env[entry.legacyEnvName];
    if (raw === undefined || (entry.family !== 'flags' && !raw.trim())) continue;
    const numeric = entry.family === 'spaceEvents' ? Number(raw) : undefined;
    (overlay[entry.family] ??= {})[entry.key] = Number.isInteger(numeric) ? numeric : raw;
  }
  return overlay;
}

export function isDeliverySetting(entry: DaemonConfigKeyEntry): boolean {
  return entry.family === 'deliveryTiming' || entry.family === 'deliveryPolicy';
}

function parseEnvValue(raw: unknown, entry: DaemonConfigKeyEntry) {
  if (
    typeof raw === 'string' &&
    (entry.family === 'deliveryTiming' || entry.key === 'messageDeliveryMaxRetries')
  ) {
    const value =
      entry.key === 'deliveryConsumptionTimeoutMs' ? Number(raw) : Number.parseInt(raw, 10);
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }
  return parseDaemonConfigValue(raw, entry);
}

export function resolveConfig(
  layers: { file: RawConfig; env: RawConfig },
  catalog: readonly DaemonConfigKeyEntry[] = DAEMON_CONFIG_KEY_CATALOG
): ResolvedConfig {
  const config: Record<string, Record<string, unknown>> = {};
  const sourceOf: Record<string, ConfigSource> = {};
  const warnings: string[] = [];
  for (const entry of catalog) {
    const envRaw = layers.env[entry.family]?.[entry.key];
    const envValue = parseEnvValue(envRaw, entry);
    if (envRaw !== undefined && envValue === undefined) {
      warnings.push(`${entry.legacyEnvName}: invalid value for ${entryPath(entry)}, ignoring it`);
    }
    const fileRaw = layers.file[entry.family]?.[entry.key];
    const fileValue = hasJsonType(fileRaw, entry)
      ? parseDaemonConfigValue(fileRaw, entry)
      : undefined;
    if (fileRaw !== undefined && fileValue === undefined) {
      warnings.push(`${CONFIG_FILE_NAME}: invalid value for ${entryPath(entry)}, ignoring it`);
    }
    const [value, source]: [unknown, ConfigSource] =
      envValue !== undefined
        ? [envValue, 'env']
        : fileValue !== undefined
          ? [fileValue, 'file']
          : [entry.default, 'default'];
    (config[entry.family] ??= {})[entry.key] = value;
    sourceOf[entryPath(entry)] = source;
  }
  return { config: config as DaemonBehaviorConfig, sourceOf, warnings };
}

export function urlMayCarryCredentials(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    return Boolean(url.username || url.password || url.search || url.hash || url.pathname !== '/');
  } catch {
    return false;
  }
}

export function planMigration(
  env: Record<string, string | undefined>,
  file: Record<string, unknown>,
  catalog: readonly DaemonConfigKeyEntry[] = CONFIG_FILE_CATALOG
): { patch: RawConfig; withheld: string[]; rejected: string[] } {
  const overlay = envOverlay(env, catalog);
  const patch: RawConfig = {};
  const withheld: string[] = [];
  const rejected: string[] = [];
  for (const entry of catalog) {
    const value = parseEnvValue(overlay[entry.family]?.[entry.key], entry);
    const section = file[entry.family];
    const current = isPlainObject(section) ? section[entry.key] : undefined;
    if (value === undefined) continue;
    if (!hasJsonType(value, entry) || parseDaemonConfigValue(value, entry) === undefined)
      rejected.push(entryPath(entry));
    else if (value === current) continue;
    else if (urlMayCarryCredentials(value)) withheld.push(entryPath(entry));
    else (patch[entry.family] ??= {})[entry.key] = value;
  }
  return { patch, withheld, rejected };
}

export function daemonDbPath(dataDir: string, dbPath?: string): string {
  return dbPath || join(dataDir, 'data', 'daemon.db');
}

export function structuredLogPath(input: {
  logFile: string | undefined;
  nodeEnv: string;
  dataDir: string;
  dbPath: string;
}): string | undefined {
  const logFile = input.logFile?.trim();
  if (logFile === '0' || logFile?.toLowerCase() === 'off') return undefined;
  if (logFile) return logFile;
  if (input.nodeEnv === 'test') return undefined;
  const defaultDbPath = daemonDbPath(input.dataDir);
  const absoluteDbPath = input.dbPath === ':memory:' ? input.dbPath : resolve(input.dbPath);
  const isolatable = absoluteDbPath !== defaultDbPath && dirname(absoluteDbPath) !== '.';
  return isolatable
    ? join(dirname(absoluteDbPath), 'logs', `${basename(absoluteDbPath) || 'daemon'}.jsonl`)
    : join(input.dataDir, 'logs', 'daemon.jsonl');
}

export function sqlQueryObservabilityEnabled(resolved: ResolvedConfig, nodeEnv: string): boolean {
  return resolved.sourceOf['startup.sqlQueryObservability'] === 'default'
    ? nodeEnv !== 'test'
    : resolved.config.startup?.sqlQueryObservability === true;
}

/** @public */
export function diffConfig(
  before: DaemonBehaviorConfig,
  after: DaemonBehaviorConfig,
  catalog: readonly DaemonConfigKeyEntry[] = DAEMON_CONFIG_KEY_CATALOG
): { live: string[]; restart: string[] } {
  const live: string[] = [];
  const restart: string[] = [];
  for (const entry of catalog) {
    const read = (config: DaemonBehaviorConfig) =>
      (config[entry.family] as Record<string, unknown> | undefined)?.[entry.key];
    if (read(before) === read(after)) continue;
    (entry.appliesAt === 'live' ? live : restart).push(entryPath(entry));
  }
  return { live, restart };
}

function resolveLayers(
  parsed: ParsedConfigText,
  envConfig: RawConfig,
  catalog: readonly DaemonConfigKeyEntry[]
): ResolvedConfig {
  return resolveConfig({ file: parsed.config, env: envConfig }, catalog);
}

function startupNotices(
  parsed: ParsedConfigText,
  resolved: ResolvedConfig,
  catalog: readonly DaemonConfigKeyEntry[]
): ConfigNotices {
  const overrides = catalog
    .filter(
      (entry) =>
        resolved.sourceOf[entryPath(entry)] === 'env' &&
        parsed.config[entry.family]?.[entry.key] !== undefined
    )
    .map((entry) => `${entry.legacyEnvName} overrides config ${entryPath(entry)}`);
  return { warnings: [...parsed.problems, ...resolved.warnings], overrides };
}

export interface ConfigFileRead {
  text?: string;
  problem?: string;
}

function parseConfigFile(
  read: ConfigFileRead,
  catalog: readonly DaemonConfigKeyEntry[]
): ParsedConfigText {
  return read.problem === undefined
    ? parseConfigText(read.text, catalog)
    : { config: {}, problems: [read.problem] };
}

export interface ConfigNotices {
  warnings: string[];
  overrides: string[];
}

export const loadDaemonConfig = (superpipe()('load-daemon-config') as PipelineAPI)
  .input(['configPath', 'env', 'catalog', 'readText', 'publish'])
  .pipe('readText', 'configPath', 'read')
  .pipe(parseConfigFile, ['read', 'catalog'], 'parsed')
  .pipe(envOverlay, ['env', 'catalog'], 'envConfig')
  .pipe(resolveLayers, ['parsed', 'envConfig', 'catalog'], 'resolved')
  .pipe(startupNotices, ['parsed', 'resolved', 'catalog'], 'notices')
  .pipe('publish', ['notices', 'resolved'])
  .end('resolved') as (
  configPath: string,
  env: Record<string, string | undefined>,
  catalog: readonly DaemonConfigKeyEntry[],
  readText: (path: string) => ConfigFileRead,
  publish: (notices: ConfigNotices, resolved: ResolvedConfig) => void
) => ResolvedConfig;

export function configFilePath(dataDir: string): string {
  return join(dataDir, CONFIG_FILE_NAME);
}

export function readConfigText(path: string): ConfigFileRead {
  try {
    return { text: readFileSync(path, 'utf8') };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    return {
      problem: `${CONFIG_FILE_NAME} could not be read: ${(error as Error).message}`,
    };
  }
}

type CachedFile = ConfigFileRead & { config?: RawConfig };
const configFileReads = new Map<string, CachedFile>();

export function readConfigFileOnce(path: string): CachedFile {
  let read = configFileReads.get(path);
  if (read === undefined) {
    read = readConfigText(path);
    configFileReads.set(path, read);
  }
  return read;
}

const deliveryCatalog = DAEMON_CONFIG_KEY_CATALOG.filter(isDeliverySetting);
type DeliveryConfig = {
  [K in 'deliveryTiming' | 'deliveryPolicy']: Required<NonNullable<DaemonBehaviorConfig[K]>>;
};

let deliverySnapshot:
  | { path: string; values: (string | undefined)[]; config: DeliveryConfig }
  | undefined;

export function getDeliveryConfig(env: NodeJS.ProcessEnv = process.env): DeliveryConfig {
  const path = configFilePath(getDataDir());
  const snapshot = deliverySnapshot;
  if (
    snapshot?.path === path &&
    deliveryCatalog.every((entry, i) => env[entry.legacyEnvName] === snapshot.values[i])
  ) {
    return snapshot.config;
  }
  const { config } = loadDaemonConfig(path, env, deliveryCatalog, readConfigFileOnce, () => {});
  deliverySnapshot = {
    path,
    values: deliveryCatalog.map((entry) => env[entry.legacyEnvName]),
    config: config as DeliveryConfig,
  };
  return deliverySnapshot.config;
}

const familyCatalog = {
  flags: DAEMON_CONFIG_KEY_CATALOG.filter((entry) => entry.family === 'flags'),
  spaceEvents: DAEMON_CONFIG_KEY_CATALOG.filter((entry) => entry.family === 'spaceEvents'),
  sdkAcp: DAEMON_CONFIG_KEY_CATALOG.filter((entry) => entry.family === 'sdkAcp'),
};

export function readConfigFamily<F extends keyof typeof familyCatalog>(
  family: F,
  env: Record<string, string | undefined> = process.env
) {
  const read = readConfigFileOnce(configFilePath(getDataDir()));
  const file = (read.config ??= parseConfigText(read.text).config);
  const catalog = familyCatalog[family];
  const { config } = resolveConfig({ file, env: envOverlay(env, catalog) }, catalog);
  return config[family] as Required<NonNullable<DaemonBehaviorConfig[F]>>;
}

const providerCatalog = DAEMON_CONFIG_KEY_CATALOG.filter((entry) => entry.family === 'providers');

export function getProviderConfig(env: NodeJS.ProcessEnv = process.env) {
  const { config, sourceOf } = loadDaemonConfig(
    configFilePath(getDataDir()),
    env,
    providerCatalog,
    readConfigFileOnce,
    () => {}
  );
  const providers = config.providers as NonNullable<DaemonBehaviorConfig['providers']>;
  return {
    ...providers,
    ollamaBaseUrl: providers.ollamaBaseUrl as string,
    ollamaCloudBaseUrl: providers.ollamaCloudBaseUrl as string,
    opencodeModelsUrl: providers.opencodeModelsUrl as string,
    githubCopilotClientId: providers.githubCopilotClientId as string,
    copilotBufferExhaustionThreshold: providers.copilotBufferExhaustionThreshold as number,
    kimiRegion: explicitKimiRegion({ config, sourceOf }),
  };
}

export function explicitKimiRegion({
  config,
  sourceOf,
}: Pick<ResolvedConfig, 'config' | 'sourceOf'>): string | undefined {
  return sourceOf['providers.kimiRegion'] === 'default' ? undefined : config.providers?.kimiRegion;
}
