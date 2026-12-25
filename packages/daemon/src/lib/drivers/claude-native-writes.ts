import { prepareDaemonWorkerSandbox } from './daemon-scratch.ts';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { readGit } from '../read-git.ts';
import { queueSettingsWrite, resolveSettingsTarget } from '../settings-target.ts';
import { workerWorkEnvironment } from '../work-locations.ts';
import { secretNamePatterns } from '../neo/secret-read-rules.ts';
import {
  excludeWorkerConfig,
  prepareWorkerSandbox,
  workerSandboxPaths,
  workerSecretPaths,
  workerWritableRoots,
} from './worker-sandbox.ts';

const WorkSettings = z.object({ env: z.record(z.string(), z.unknown()).optional() }).loose();
const AllowRules = z
  .object({
    permissions: z
      .object({ allow: z.array(z.string()).optional() })
      .loose()
      .optional(),
  })
  .loose();
const Marker = z.object({ roots: z.array(z.string().refine(isAbsolute)).min(1) });

type SettingsTracking = 'tracked' | 'untracked' | 'unverified';

export class ClaudeSettingsPolicyError extends Error {
  constructor(tracking: Exclude<SettingsTracking, 'untracked'>) {
    super(
      tracking === 'tracked'
        ? 'The Claude settings file required for the native write policy is tracked by Git. Use a checkout where .claude/settings.local.json and its target are untracked.'
        : 'Git could not verify the Claude settings file required for the native write policy. Make the checkout readable by Git, then try again.'
    );
  }
}

const RUNTIME_MANAGED_ENV_KEYS = [
  'TMPDIR',
  'TMP',
  'TEMP',
  'CLAUDE_CODE_TMPDIR',
  'XDG_CACHE_HOME',
  'GH_CONFIG_DIR',
  'HYPERNEO_WORKTREES',
  'HYPERNEO_EVIDENCE',
  'HYPERNEO_BUILDS',
] as const;
const managedEnv = (env: Record<string, string>) =>
  Object.fromEntries(RUNTIME_MANAGED_ENV_KEYS.map((key) => [key, env[key]]));
const markerPath = (root: string) => join(root, '.git/hyperneo-native-writes.json');
const settingsPath = (root: string) => join(root, '.claude/settings.local.json');
const editRule = (path: string, tree = false) =>
  `Edit(/${path.replace(/([*?[\]\\])/g, '\\$1')}${tree ? '/**' : ''})`;
let pending: Promise<void> = Promise.resolve();

function policy(root: string, roots: string[], siblings: string[]) {
  return {
    env: workerSandboxPaths(root),
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      excludedCommands: [],
      filesystem: {
        denyRead: [...workerSecretPaths(), ...secretNamePatterns(homedir())],
        allowWrite: [root, join(root, '.git'), ...workerWritableRoots(root)],
        denyWrite: [
          ...roots,
          ...siblings.filter((sibling) => sibling !== root),
          markerPath(root),
          settingsPath(root),
          workerSandboxPaths(root).GH_CONFIG_DIR,
          join(root, '.git/hyperneo-worker-sandbox'),
        ],
      },
      network: {
        allowedDomains: ['*'],
        allowAllUnixSockets: true,
        allowLocalBinding: true,
      },
    },
    permissions: {
      allow: [editRule(root, true)],
      deny: [
        ...secretNamePatterns(homedir()).map((path) => `Read(/${path})`),
        ...workerSecretPaths().flatMap((path) => [
          editRule(path).replace(/^Edit\(/, 'Read('),
          editRule(path, true).replace(/^Edit\(/, 'Read('),
        ]),
        ...[...roots, ...siblings.filter((sibling) => sibling !== root)].map((path) =>
          editRule(path, true)
        ),
        editRule(settingsPath(root)),
        editRule(markerPath(root)),
      ],
      disableBypassPermissionsMode: 'disable',
    },
  };
}

export async function writeAtomic(path: string, value: unknown) {
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  try {
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function settingsTracking(path: string, cwd = dirname(path)): Promise<SettingsTracking> {
  const env = { ...process.env, LC_ALL: 'C' } as Record<string, string>;
  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
    'GIT_CEILING_DIRECTORIES',
  ])
    delete env[key];
  try {
    await readGit(cwd, ['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', path], {
      env,
      timeoutMs: null,
    });
    return 'tracked';
  } catch (error) {
    const problem = error instanceof Error ? error.message : '';
    return /^error: pathspec [^]* did not match any file\(s\) known to git/m.test(problem) ||
      problem.startsWith('fatal: not a git repository')
      ? 'untracked'
      : 'unverified';
  }
}

async function requireUntrackedPolicy(root: string) {
  const folder = join(root, '.claude');
  if (!(await lstat(folder)).isDirectory())
    throw new Error('Native write policy requires an in-clone .claude directory');
  const path = join(await realpath(folder), 'settings.local.json');
  const target = await resolveSettingsTarget(path);
  const direct = await settingsTracking(path);
  const tracking =
    direct === 'untracked' && target !== path ? await settingsTracking(target) : direct;
  if (tracking !== 'untracked') throw new ClaudeSettingsPolicyError(tracking);
  return path;
}

async function install(root: string, roots: string[], daemonOwned = false) {
  const siblings = (await readdir(dirname(root), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(dirname(root), entry.name));
  const workers: { root: string; roots: string[] }[] = [];
  for (const sibling of siblings) {
    if (sibling === root) continue;
    try {
      workers.push({
        root: sibling,
        ...Marker.parse(JSON.parse(await readFile(markerPath(sibling), 'utf8'))),
      });
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  await mkdir(join(root, '.claude'), { recursive: true });
  const path = await requireUntrackedPolicy(root);
  const refreshes = await Promise.all(
    workers.map(async (worker) => ({ worker, path: await requireUntrackedPolicy(worker.root) }))
  );
  await (daemonOwned ? prepareDaemonWorkerSandbox : prepareWorkerSandbox)(root);
  await writeAtomic(path, policy(root, roots, siblings));
  await excludeWorkerConfig(root, '/.claude/settings.local.json');
  await writeAtomic(markerPath(root), { roots });
  for (const { worker, path } of refreshes) {
    const computed = policy(worker.root, worker.roots, siblings);
    const existing = await readFile(path, 'utf8')
      .then(JSON.parse)
      .catch(() => computed);
    await writeAtomic(path, withSecretDenials(computed, existing));
  }
}

export function installClaudeNativeWrites(
  directory: string,
  roots: string[],
  daemonOwned = false
): Promise<void> {
  const next = pending
    .catch(() => {})
    .then(() =>
      install(resolve(directory), [...new Set(roots.map((root) => resolve(root)))], daemonOwned)
    );
  pending = next;
  return next;
}

function withSecretDenials(
  computed: ReturnType<typeof policy>,
  existing: Partial<ReturnType<typeof policy>>,
  resetFilesystem = false
) {
  return {
    ...computed,
    ...existing,
    env: { ...(existing?.env ?? computed.env), ...managedEnv(computed.env) },
    permissions: {
      ...computed.permissions,
      ...existing?.permissions,
      deny: [...new Set([...computed.permissions.deny, ...(existing?.permissions?.deny ?? [])])],
    },
    sandbox: {
      ...computed.sandbox,
      ...existing?.sandbox,
      network: {
        ...computed.sandbox.network,
        ...existing?.sandbox?.network,
        allowAllUnixSockets: computed.sandbox.network.allowAllUnixSockets,
      },
      filesystem: {
        ...(resetFilesystem
          ? computed.sandbox.filesystem
          : { ...computed.sandbox.filesystem, ...existing?.sandbox?.filesystem }),
        denyRead: [
          ...new Set([
            ...computed.sandbox.filesystem.denyRead,
            ...(existing?.sandbox?.filesystem?.denyRead ?? []),
          ]),
        ],
      },
    },
  };
}

export async function readClaudeWorkerSandbox(directory: string | undefined, daemonOwned = false) {
  if (!directory) return null;
  const marker = await readFile(markerPath(directory), 'utf8').catch((error) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  if (marker === null) {
    const settings = await readClaudeWorkSettings(directory).catch(() => null);
    if (settings?.existing.env?.HYPERNEO_EVIDENCE !== undefined)
      await (await prepareClaudeWorkEnvironment(directory))();
    return null;
  }
  const { roots } = Marker.parse(JSON.parse(marker));
  const path = await requireUntrackedPolicy(directory);
  const existing = await readFile(path, 'utf8')
    .then(JSON.parse)
    .catch(() => ({}));
  if (existing?.sandbox?.enabled !== false)
    await (daemonOwned ? prepareDaemonWorkerSandbox : prepareWorkerSandbox)(directory);
  const computed = policy(directory, roots, []);
  const before = JSON.stringify(existing);
  const upgraded = withSecretDenials(computed, existing, true);
  const env: Record<string, string> = { ...upgraded.env };
  if (upgraded.sandbox.enabled === false) {
    for (const key of RUNTIME_MANAGED_ENV_KEYS) {
      if (!key.startsWith('HYPERNEO_')) delete env[key];
    }
  }
  const normalized = { ...upgraded, env };
  if (before !== JSON.stringify(normalized)) await writeAtomic(path, normalized);
  return normalized;
}

async function readClaudeWorkSettings(directory: string) {
  const folder = join(directory, '.claude');
  const directoryEntry = await stat(folder).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (directoryEntry && !directoryEntry.isDirectory())
    throw new Error('Claude settings require a directory');
  const path = directoryEntry
    ? await resolveSettingsTarget(settingsPath(directory))
    : settingsPath(await realpath(directory));
  const entry = await lstat(path).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (entry && !entry.isFile()) throw new Error('Claude settings must be a regular file');
  return {
    folder,
    path,
    gitCwd: directoryEntry ? dirname(path) : directory,
    existing: WorkSettings.parse(entry ? JSON.parse(await readFile(path, 'utf8')) : {}),
  };
}

export async function allowClaudeWorktreeEdits(repo: string, worktree: string) {
  await mkdir(join(repo, '.claude'), { recursive: true });
  const { path } = await readClaudeWorkSettings(repo);
  await queueSettingsWrite(path, async () => {
    const current = await readClaudeWorkSettings(repo);
    if (current.path !== path) throw new Error('Claude settings target changed before writing');
    if ((await settingsTracking(path, current.gitCwd)) !== 'untracked') return;
    const { permissions = {} } = AllowRules.parse(current.existing);
    const workers = join(repo, '.claude/worktrees/neo-');
    const prefix = editRule(workers).slice(0, -1);
    const listed = await Promise.all(
      (permissions.allow ?? []).map(async (rule) => {
        if (!rule.startsWith(prefix) || !rule.endsWith('/**)')) return rule;
        return stat(`${workers}${rule.slice(prefix.length, -4)}`).then(
          () => rule,
          () => null
        );
      })
    );
    const kept = listed.filter((rule) => rule !== null);
    await excludeWorkerConfig(repo, '/.claude/settings.local.json');
    await writeAtomic(path, {
      ...current.existing,
      permissions: { ...permissions, allow: [...new Set([...kept, editRule(worktree, true)])] },
    });
  });
}

export async function prepareClaudeWorkEnvironment(directory: string) {
  await readClaudeWorkSettings(directory);
  return async () => {
    const { path } = await readClaudeWorkSettings(directory);
    await queueSettingsWrite(path, async () => {
      const {
        folder,
        path: currentPath,
        gitCwd,
        existing,
      } = await readClaudeWorkSettings(directory);
      if (currentPath !== path) throw new Error('Claude settings target changed before writing');
      if ((await settingsTracking(path, gitCwd)) !== 'untracked') return;
      await mkdir(folder, { recursive: true });
      const env: Record<string, unknown> = { ...existing.env, ...workerWorkEnvironment(directory) };
      delete env.HYPERNEO_EVIDENCE;
      await writeAtomic(path, {
        ...existing,
        env,
      });
    });
  };
}
