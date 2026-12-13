import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  CONFIG_FILE_CATALOG,
  configFilePath,
  loadDaemonConfig,
  planMigration,
  readConfigText,
  type ConfigFileRead,
  type ConfigNotices,
  type ResolvedConfig,
} from '@hyperneo/daemon/lib/config-file';
import { resolveDataDir } from '@hyperneo/daemon/lib/data-dir';
import superpipe, { type PipelineAPI } from 'superpipe';
import { parseArgs, type CliOptions } from './cli-utils.ts';

type Env = Record<string, string | undefined>;
type Patch = Record<string, Record<string, unknown>>;

const USAGE =
  'Usage: hyperneo config show [--port <port>] [--host <host>] | hyperneo config migrate';

function showFlags(args: string[]): CliOptions {
  const { options, error } = parseArgs(args);
  const { port, host, ...rest } = options;
  if (error || Object.keys(rest).length) throw new Error(error ?? USAGE);
  return { port, host };
}

function configLines(resolved: ResolvedConfig, flags: CliOptions): string[] {
  const flagValues: Record<string, unknown> = {
    'server.port': flags.port,
    'server.host': flags.host,
  };
  return CONFIG_FILE_CATALOG.map((entry) => {
    const path = `${entry.family}.${entry.key}`;
    const flag = flagValues[path];
    const value =
      flag ?? (resolved.config[entry.family] as Record<string, unknown> | undefined)?.[entry.key];
    const source = flag !== undefined ? 'flag' : resolved.sourceOf[path];
    const shown = value === undefined ? '(unset)' : JSON.stringify(value);
    return `${path} = ${shown}  (${source}${source === 'env' ? ` ${entry.legacyEnvName}` : ''})`;
  });
}

function printWarnings(notices: ConfigNotices): void {
  for (const warning of notices.warnings) console.error(`warning: ${warning}`);
}

const show = (superpipe({})('config-show') as PipelineAPI)
  .input(['args', 'configPath', 'env'])
  .pipe(showFlags, 'args', 'flags')
  .pipe(
    (configPath: string, env: Env) =>
      loadDaemonConfig(configPath, env, CONFIG_FILE_CATALOG, readConfigText, printWarnings),
    ['configPath', 'env'],
    'resolved'
  )
  .pipe(configLines, ['resolved', 'flags'], 'lines')
  .end('lines') as (args: string[], configPath: string, env: Env) => string[];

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

function migrationLines(patch: Patch, configPath: string): string[] {
  const written = CONFIG_FILE_CATALOG.filter(
    (entry) => patch[entry.family]?.[entry.key] !== undefined
  ).map(
    (entry) =>
      `${entry.family}.${entry.key} = ${JSON.stringify(patch[entry.family][entry.key])}  (from ${entry.legacyEnvName})`
  );
  return written.length
    ? [
        `Wrote ${written.length} value(s) to ${configPath}:`,
        ...written,
        'Env vars still win over the file; remove them from your launch environment when ready.',
      ]
    : [`Nothing to migrate: ${configPath} already holds every env value.`];
}

function writeConfig(configPath: string, patch: Patch, updated: Record<string, unknown>): void {
  if (!Object.keys(patch).length) return;
  mkdirSync(dirname(configPath), { recursive: true });
  const temporary = `${configPath}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(updated, null, 2)}\n`);
  renameSync(temporary, configPath);
}

const migrate = (superpipe({})('config-migrate') as PipelineAPI)
  .input(['args', 'configPath', 'env'])
  .pipe((args: string[]) => {
    if (args.length) throw new Error(USAGE);
  }, 'args')
  .pipe(readConfigText, 'configPath', 'read')
  .pipe(fileObject, 'read', 'file')
  .pipe(
    (env: Env, file: Record<string, unknown>) => planMigration(env, file),
    ['env', 'file'],
    'patch'
  )
  .pipe(mergePatch, ['file', 'patch'], 'updated')
  .pipe(writeConfig, ['configPath', 'patch', 'updated'])
  .pipe(migrationLines, ['patch', 'configPath'], 'lines')
  .end('lines') as (args: string[], configPath: string, env: Env) => string[];

export function runConfigCommand(args: string[], env: Env): number {
  const run = args[0] === 'show' ? show : args[0] === 'migrate' ? migrate : undefined;
  if (!run) {
    console.error(USAGE);
    return 1;
  }
  try {
    const configPath = configFilePath(env.HYPERNEO_DATA_DIR || resolveDataDir());
    for (const line of run(args.slice(1), configPath, env)) console.log(line);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
