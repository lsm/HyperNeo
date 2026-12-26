import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  configFileCatalog,
  configFilePath,
  daemonDbPath,
  explicitKimiRegion,
  loadDaemonConfig,
  planMigration,
  readConfigText,
  sqlQueryObservabilityEnabled,
  structuredLogPath,
  urlMayCarryCredentials,
  type ConfigFileRead,
  type ConfigNotices,
  type ResolvedConfig,
} from '@hyperneo/daemon/lib/config-file';
import { resolveDataDir } from '@hyperneo/daemon/lib/data-dir';
import { secureDataRoot } from '@hyperneo/daemon/lib/data-root-private';
import superpipe, { type PipelineAPI } from 'superpipe';
import { parseArgs, type CliOptions } from './cli-utils.ts';

type Env = Record<string, string | undefined>;
type Patch = Record<string, Record<string, unknown>>;
type Migration = ReturnType<typeof planMigration>;

const USAGE =
  'Usage: hyperneo config show [--port <port>] [--host <host>] [--db-path <path>] | hyperneo config migrate';

function showFlags(args: string[]): CliOptions {
  const { options, error } = parseArgs(args);
  const { port, host, dbPath, ...rest } = options;
  if (error || Object.keys(rest).length) throw new Error(error ?? USAGE);
  return { port, host, dbPath };
}

function configLines(
  resolved: ResolvedConfig,
  flags: CliOptions,
  env: Env,
  dataDir: string
): string[] {
  const nodeEnv = env.NODE_ENV || 'development';
  const derived: Record<string, unknown> = {
    'logging.logFile': structuredLogPath({
      logFile: resolved.config.logging?.logFile,
      nodeEnv,
      dataDir,
      dbPath: flags.dbPath ?? daemonDbPath(dataDir, env.DB_PATH),
    }),
    'startup.sqlQueryObservability': sqlQueryObservabilityEnabled(resolved, nodeEnv),
    'providers.kimiRegion': explicitKimiRegion(resolved),
  };
  const flagValues: Record<string, unknown> = {
    'server.port': flags.port,
    'server.host': flags.host,
  };
  return configFileCatalog().map((entry) => {
    const path = `${entry.family}.${entry.key}`;
    const flag = flagValues[path];
    const value =
      flag ??
      (path in derived
        ? derived[path]
        : (resolved.config as Record<string, Record<string, unknown> | undefined>)[entry.family]?.[
            entry.key
          ]);
    const source = flag !== undefined ? 'flag' : resolved.sourceOf[path];
    const shown =
      value === undefined
        ? path === 'providers.kimiRegion'
          ? '(inferred by the Kimi provider)'
          : '(unset)'
        : urlMayCarryCredentials(value)
          ? `${JSON.stringify(`${new URL(value as string).origin}/…`)} (rest hidden: it may carry credentials)`
          : JSON.stringify(value);
    return `${path} = ${shown}  (${source}${source === 'env' ? ` ${entry.legacyEnvName}` : ''})`;
  });
}

function printWarnings(notices: ConfigNotices): void {
  for (const warning of notices.warnings) console.error(`warning: ${warning}`);
}

const show = (superpipe({})('config-show') as PipelineAPI)
  .input(['args', 'dataDir', 'env'])
  .pipe(showFlags, 'args', 'flags')
  .pipe(
    (dataDir: string, env: Env) =>
      loadDaemonConfig(
        configFilePath(dataDir),
        env,
        configFileCatalog(),
        readConfigText,
        printWarnings
      ),
    ['dataDir', 'env'],
    'resolved'
  )
  .pipe(configLines, ['resolved', 'flags', 'env', 'dataDir'], 'lines')
  .end('lines') as (args: string[], dataDir: string, env: Env) => string[];

function fileObject(read: ConfigFileRead): Record<string, unknown> {
  if (read.problem) throw new Error(read.problem);
  if (read.text === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {}
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new Error('config.json is not a JSON object; fix it first, it was left unchanged');
  return parsed as Record<string, unknown>;
}

function mergePatch(file: Record<string, unknown>, patch: Patch): Record<string, unknown> {
  const next = { ...file };
  for (const [family, values] of Object.entries(patch)) {
    const section = next[family];
    const kept = typeof section === 'object' && section !== null && !Array.isArray(section);
    next[family] = kept ? { ...section, ...values } : values;
  }
  return next;
}

function migrationLines(plan: Migration, configPath: string): string[] {
  const { patch, withheld, rejected } = plan;
  const written = configFileCatalog()
    .filter((entry) => patch[entry.family]?.[entry.key] !== undefined)
    .map(
      (entry) =>
        `${entry.family}.${entry.key} = ${JSON.stringify(patch[entry.family][entry.key])}  (from ${entry.legacyEnvName})`
    );
  const skipped = [
    ...(withheld.length
      ? [
          `Not copied, because the URL may carry credentials; set it by hand: ${withheld.join(', ')}`,
        ]
      : []),
    ...(rejected.length
      ? [`Not copied, because config.json would not accept the value: ${rejected.join(', ')}`]
      : []),
  ];
  const lines = written.length
    ? [
        `Wrote ${written.length} value(s) to ${configPath}:`,
        ...written,
        'Env vars still win over the file; remove them from your launch environment when ready.',
      ]
    : [`No values to write to ${configPath}.`];
  return [...lines, ...skipped];
}

function writeConfig(
  configPath: string,
  read: ConfigFileRead,
  plan: Migration,
  updated: Record<string, unknown>
): void {
  if (!Object.keys(plan.patch).length) return;
  secureDataRoot(dirname(configPath), { log: (line) => console.error(line) });
  const temporary = `${configPath}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(updated, null, 2)}\n`, { mode: 0o600 });
    if (readConfigText(configPath).text !== read.text)
      throw new Error(
        'config.json changed while migrating; it was left unchanged, run migrate again'
      );
    renameSync(temporary, configPath);
  } finally {
    rmSync(temporary, { force: true });
  }
}

const migrate = (superpipe({})('config-migrate') as PipelineAPI)
  .input(['args', 'dataDir', 'env'])
  .pipe(configFilePath, 'dataDir', 'configPath')
  .pipe((args: string[]) => {
    if (args.length) throw new Error(USAGE);
  }, 'args')
  .pipe(readConfigText, 'configPath', 'read')
  .pipe(fileObject, 'read', 'file')
  .pipe(
    (env: Env, file: Record<string, unknown>) => planMigration(env, file),
    ['env', 'file'],
    'plan'
  )
  .pipe(
    (file: Record<string, unknown>, plan: Migration) => mergePatch(file, plan.patch),
    ['file', 'plan'],
    'updated'
  )
  .pipe(writeConfig, ['configPath', 'read', 'plan', 'updated'])
  .pipe(migrationLines, ['plan', 'configPath'], 'lines')
  .end('lines') as (args: string[], dataDir: string, env: Env) => string[];

export function runConfigCommand(args: string[], env: Env): number {
  const run = args[0] === 'show' ? show : args[0] === 'migrate' ? migrate : undefined;
  if (!run) {
    console.error(USAGE);
    return 1;
  }
  try {
    for (const line of run(args.slice(1), env.HYPERNEO_DATA_DIR || resolveDataDir(), env))
      console.log(line);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
