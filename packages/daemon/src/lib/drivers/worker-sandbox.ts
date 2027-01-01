import { prepareWorkerOutputs } from '../work-cleanup/output-ownership.ts';
import { outsideCleanupScope, scopedCleanupPath } from '../work-cleanup/path-scope.ts';
import { constants } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { WorkerSandboxMode } from '@hyperneo/shared';
import { parse, stringify } from 'smol-toml';
import { getDataDir, workerRoot } from '../data-dir.ts';
import { secretHomePaths, secretNamePatterns } from '../neo/secret-read-rules.ts';
import {
  workerTemporaryEnvironment,
  workerWorkEnvironment,
  workerWorkLocations,
} from '../work-locations.ts';
import type { CodexAppServer } from './codex-app-server.ts';
import { fileExists } from './file-presence.ts';

let readWorkerSandbox = (): WorkerSandboxMode => 'off';

export function configureWorkerSandbox(read: () => WorkerSandboxMode) {
  readWorkerSandbox = read;
}

export function workerSandboxOn(requested?: boolean) {
  const mode = readWorkerSandbox();
  return mode === 'always' || (mode === 'on-demand' && requested === true);
}

export function workerWritableRoots(root: string, job?: string) {
  const locations = workerWorkLocations(root, job);
  return [locations.builds, locations.scratch, locations.cache];
}

export function workerSandboxPaths(root: string, job?: string) {
  const locations = workerWorkLocations(root, job);
  return {
    ...workerWorkEnvironment(root, job),
    ...workerTemporaryEnvironment(locations.scratch),
    XDG_CACHE_HOME: locations.cache,
    GH_CONFIG_DIR: locations.ghConfig,
  };
}

export async function releaseWorkerSandbox(root: string | null | undefined, job?: string) {
  if (!root) return;
  await removeWorkFolder(workerWorkLocations(root, job).scratch);
}

export async function releaseWorkerWorkFolders(root: string) {
  if (!isAbsolute(root)) return;
  try {
    if (process.platform === 'darwin') await scopedCleanupPath(root);
    await lstat(root);
    return;
  } catch (error) {
    if (outsideCleanupScope(error)) return;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const { builds, scratch, ghConfig } = workerWorkLocations(root);
  const failed = (
    await Promise.allSettled([
      removeWorkFolder(builds),
      removeWorkFolder(scratch),
      removeWorkFolder(ghConfig),
    ])
  )
    .filter((result) => result.status === 'rejected')
    .map((result) => result.reason);
  if (failed.length) throw new AggregateError(failed, 'Worker work folders were retained.');
}

async function removeWorkFolder(folder: string) {
  const category = dirname(folder);
  const cleanupPath = (path: string) =>
    scopedCleanupPath(path).catch((error: NodeJS.ErrnoException) => {
      if (outsideCleanupScope(error) || error.code === 'ENOENT') return null;
      throw error;
    });
  const canonical = await cleanupPath(category);
  if (canonical === null) return;
  const allowed = await Promise.all(workFolderRoots(basename(category)).map(cleanupPath));
  if (
    !allowed.some((root) => root !== null && canonical === join(root, 'work', basename(category)))
  )
    throw new Error(`${category} resolves outside its work folder; kept.`);
  await rmdir(join(canonical, basename(folder))).catch((error: NodeJS.ErrnoException) => {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes(error.code ?? '')) throw error;
  });
}

function workFolderRoots(category: string): string[] {
  if (category === 'gh-config') return [getDataDir()];
  if (category === 'builds' || category === 'scratch') return [workerRoot()];
  return [];
}

export async function prepareWorkerSandbox(root: string, job?: string) {
  if (!(await lstat(join(root, '.git'))).isDirectory())
    throw new Error('Worker Git directory must be in-clone');
  await prepareWorkerOutputs(root, job);
  const env = workerSandboxPaths(root, job);
  const runtime = workerWorkLocations(root, job).scratch;
  for (const path of new Set([
    runtime,
    ...Object.entries(env)
      .filter(([key]) => key !== 'CARGO_BUILD_BUILD_DIR')
      .map(([, value]) => value),
  ])) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    if (path !== runtime && path !== env.XDG_CACHE_HOME && path !== env.GH_CONFIG_DIR) continue;
    const entry = await lstat(path);
    const owner = process.platform === 'win32' ? entry.uid : (process.getuid?.() ?? entry.uid);
    if (!entry.isDirectory() || entry.uid !== owner)
      throw new Error('Worker runtime roots must be owned private directories');
    if (process.platform !== 'win32') await chmod(path, 0o700);
  }
  const ghConfig = join(env.GH_CONFIG_DIR, 'config.yml');
  const temporaryGhConfig = `${ghConfig}.${crypto.randomUUID()}.tmp`;
  try {
    await copyFile(
      join(homedir(), '.config/gh/config.yml'),
      temporaryGhConfig,
      constants.COPYFILE_EXCL
    );
    await rename(temporaryGhConfig, ghConfig);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await rm(ghConfig, { force: true });
  } finally {
    await rm(temporaryGhConfig, { force: true });
  }
  await writeFile(join(root, '.git/hyperneo-worker-sandbox'), 'restricted');
  return env;
}

export function codexWorkerSandbox(root: string, job?: string) {
  const env = workerSandboxPaths(root, job);
  const writableRoots = [root, join(root, '.git'), ...new Set(workerWritableRoots(root, job))];
  return {
    permissions: 'hyperneo-worker',
    config: {
      features: {
        network_proxy: {
          enabled: true,
          domains: { '*': 'allow' },
          dangerously_allow_all_unix_sockets: true,
          allow_local_binding: true,
        },
      },
      permissions: {
        'hyperneo-worker': {
          filesystem: {
            ':root': 'read',
            ...Object.fromEntries(writableRoots.map((path) => [path, 'write'])),
            ...Object.fromEntries(
              ['.agents', '.codex', '.aws'].map((path) => [join(root, path), 'read'])
            ),
            ...Object.fromEntries(workerSecretPaths().map((path) => [path, 'deny'])),
            ...Object.fromEntries(secretNamePatterns(homedir()).map((path) => [path, 'deny'])),
          },
          network: {
            enabled: true,
            domains: { '*': 'allow' },
            dangerously_allow_all_unix_sockets: true,
            allow_local_binding: true,
          },
        },
      },
      shell_environment_policy: { set: env },
    },
  };
}

export function workerSecretPaths() {
  const home = homedir();
  return [
    ...new Set([
      ...secretHomePaths(home).filter((path) => path !== join(home, 'Library')),
      ...[
        '.zlogin',
        '.bash_login',
        '.codex/auth.json',
        '.config/gh/hosts.yml',
        'Library/Keychains',
        'Library/Application Support/1Password',
      ].map((path) => join(home, path)),
      join(process.env.CODEX_HOME ?? join(home, '.codex'), 'auth.json'),
      join(getDataDir(), '.provider-credential-key'),
      ...['.credentials.json', 'settings.json', 'settings.local.json'].map((path) =>
        join(process.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'), path)
      ),
    ]),
  ];
}

export async function persistCodexWorkerProfile(root: string, job?: string) {
  const directory = join(root, '.codex');
  await mkdir(directory, { recursive: true });
  if (!(await lstat(directory)).isDirectory()) throw new Error('Worker config must be in-clone');
  const path = join(directory, 'config.toml');
  const entry = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  let previous = '';
  try {
    if (entry && !(await entry.stat()).isFile())
      throw new Error('Worker config must be a regular file');
    if (entry) previous = await entry.readFile('utf8');
  } finally {
    await entry?.close();
  }
  const existing = parse(previous);
  const profiles = existing.permissions as
    | Record<string, { filesystem?: Record<string, unknown> }>
    | undefined;
  if (entry && profiles?.['hyperneo-worker']?.filesystem?.[root] !== 'write')
    throw new Error('Prepared worker cannot replace unmanaged or tracked .codex/config.toml');
  const config = codexWorkerSandbox(root, job).config;
  const profile = config.permissions['hyperneo-worker'];
  const text = stringify({
    ...existing,
    permissions: { ...(existing.permissions as object), 'hyperneo-worker': profile },
    features: { ...(existing.features as object), ...config.features },
    shell_environment_policy: {
      ...(existing.shell_environment_policy as object),
      set: config.shell_environment_policy.set,
    },
  });
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  await writeFile(temporary, text, { flag: 'wx', mode: 0o600 });
  await rename(temporary, path);
  if (!entry) await excludeWorkerConfig(root, '/.codex/config.toml');
}

export async function excludeWorkerConfig(root: string, pattern: string) {
  if (!(await lstat(join(root, '.git'))).isDirectory())
    throw new Error('Worker Git directory must be in-clone');
  const directory = join(root, '.git/info');
  await mkdir(directory, { recursive: true });
  if (!(await lstat(directory)).isDirectory()) throw new Error('Git info must be in-clone');
  const path = join(directory, 'exclude');
  const entry = await lstat(path).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (entry && !entry.isFile()) throw new Error('Git exclude must be a regular file');
  if (constants.O_NOFOLLOW === undefined) throw new Error('Git exclude guard requires O_NOFOLLOW');
  const handle = await open(
    path,
    constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
    0o600
  );
  try {
    const previous = await handle.readFile('utf8');
    if (!previous.split('\n').includes(pattern)) await handle.appendFile(`\n${pattern}\n`);
  } finally {
    await handle.close();
  }
}

export function workerSandboxMarked(root: string) {
  return fileExists(join(root, '.git/hyperneo-worker-sandbox'));
}

export async function resumeWorkerSandbox(root: string, job?: string) {
  if (!(await workerSandboxMarked(root))) return null;
  await prepareWorkerSandbox(root, job);
  await persistCodexWorkerProfile(root, job);
  return codexWorkerSandbox(root, job);
}

export async function requireCodexWorkerProfile(server: Pick<CodexAppServer, 'call'>, cwd: string) {
  const profiles = (await server.call('permissionProfile/list', { cwd })) as {
    data?: { id: string; allowed: boolean }[];
  };
  if (!profiles?.data?.some((profile) => profile.id === 'hyperneo-worker' && profile.allowed))
    throw new Error('Codex must support the prepared worker permission profile');
}
