import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import fs, {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createPushedWorkerRepo } from '../../../helpers/native-worker-worktree';
import {
  cleanupOwnedWorktree,
  planWorkPlacement,
  planOwnedWorktreeCleanup,
  WORKTREE_IN_USE,
  WORKTREE_MARKED,
  WORKTREE_REFERENCED,
  WORKTREE_SUBMODULES,
  WORKTREE_UNSAVED,
  procFolderInUse,
} from '../../../../src/lib/drivers/work-placement';
import {
  exclusiveWorkerRoot,
  isExclusiveWorkerPath,
} from '../../../../src/lib/drivers/exclusive-worker-workspace';
import { workerWorkKey, workerWorkLocations } from '../../../../src/lib/work-locations';

const runs: string[] = [];
afterEach(() => {
  for (const run of runs.splice(0)) rmSync(run, { recursive: true, force: true });
});

describe('planWorkPlacement', () => {
  test.each([
    ['a plain folder runs in place', null, { kind: 'in_place' }],
    ['a linked worktree runs in place', { repo: '/r', linked: true }, { kind: 'in_place' }],
    [
      'a main checkout gets its own worktree',
      { repo: '/r', linked: false },
      { kind: 'worktree', repo: '/r' },
    ],
  ] as const)('%s', (_label, checkout, expected) => {
    expect(planWorkPlacement(checkout)).toEqual(expected);
  });
});

describe('planOwnedWorktreeCleanup', () => {
  const facts = {
    dirty: false,
    pushed: true,
    submodules: false,
    inUse: false,
    otherCloneState: false,
  };
  test.each([
    ['clean and published', {}, { value: true }],
    ['unsaved edits', { dirty: true }, { reason: WORKTREE_UNSAVED[0] }],
    ['unpublished commit', { pushed: false }, { reason: WORKTREE_UNSAVED[1] }],
    [
      'clone stash or secondary worktree',
      { otherCloneState: true },
      { reason: WORKTREE_UNSAVED[2] },
    ],
    ['submodule', { submodules: true }, { reason: WORKTREE_SUBMODULES }],
    ['running process', { inUse: true }, { reason: WORKTREE_IN_USE }],
    [
      'open card or session',
      { protectedReason: WORKTREE_REFERENCED },
      { reason: WORKTREE_REFERENCED },
    ],
    ['existing keep marker', { protectedReason: WORKTREE_MARKED }, { reason: WORKTREE_MARKED }],
  ] as const)('%s', (_label, overrides, expected) => {
    expect(planOwnedWorktreeCleanup({ ...facts, ...overrides })).toEqual(expected);
  });
});

describe('submodule archive retention', () => {
  test.each(['clean', 'dirty', 'diverged', 'nested-dirty'])(
    'retains a worktree and its submodule data when the superproject looks clean: %s',
    async (state) => {
      const run = realpathSync(mkdtempSync(join(tmpdir(), 'worker-submodules-')));
      runs.push(run);
      const parent = createPushedWorkerRepo(run);
      mkdirSync(join(run, 'child'));
      const child = createPushedWorkerRepo(join(run, 'child'));
      if (state === 'nested-dirty') {
        mkdirSync(join(run, 'nested'));
        const nested = createPushedWorkerRepo(join(run, 'nested'));
        child.git(
          '-c',
          'protocol.file.allow=always',
          'submodule',
          'add',
          '-b',
          'dev',
          nested.origin,
          'nested'
        );
        child.git('commit', '-am', 'register nested module');
        child.git('push', 'origin', 'dev');
      }
      parent.git(
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        '-b',
        'dev',
        child.origin,
        'component'
      );
      parent.git('commit', '-am', 'register component');
      parent.git('push', 'origin', 'dev');
      const workers = join(run, 'workers'),
        folder = join(workers, 'worker');
      parent.git('worktree', 'add', '--detach', folder, 'HEAD');
      parent.git(
        '-C',
        folder,
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'update',
        '--init',
        '--recursive'
      );
      parent.git('-C', folder, 'config', 'submodule.component.ignore', 'all');
      const component = join(folder, 'component');
      const dirtyFile =
        state === 'nested-dirty'
          ? join(component, 'nested', 'preserve.txt')
          : join(component, 'preserve.txt');
      if (state === 'nested-dirty')
        parent.git('-C', component, 'config', 'submodule.nested.ignore', 'all');
      if (state === 'dirty' || state === 'nested-dirty')
        writeFileSync(dirtyFile, 'local submodule work');
      if (state === 'diverged')
        parent.git('-C', component, 'commit', '--allow-empty', '-m', 'local-only submodule commit');
      expect(parent.git('-C', folder, 'status', '--porcelain')).toBe('');
      expect(parent.git('rev-list', '--count', 'HEAD', '--not', '--remotes=origin')).toBe('0');
      const retained = await cleanupOwnedWorktree(folder, [workers]);
      expect(retained).toMatchObject({ directory: folder, removed: false });
      expect(existsSync(folder)).toBe(true);
      expect(parent.git('worktree', 'list', '--porcelain')).toContain(folder);
      if (state === 'dirty' || state === 'nested-dirty')
        expect(readFileSync(dirtyFile, 'utf8')).toBe('local submodule work');
      if (state === 'diverged')
        expect(parent.git('-C', component, 'log', '-1', '--format=%s')).toBe(
          'local-only submodule commit'
        );
    }
  );
});

describe('legacy worktree archive preserves worker files', () => {
  const priorDataDir = process.env.HYPERNEO_DATA_DIR;
  const priorWorkerRoot = process.env.HYPERNEO_WORKER_ROOT;
  afterEach(() => {
    process.env.HYPERNEO_DATA_DIR = priorDataDir;
    process.env.HYPERNEO_WORKER_ROOT = priorWorkerRoot;
  });

  const locationsWithLegacyEvidence = (root: string) => ({
    ...workerWorkLocations(root),
    evidence: join(process.env.HYPERNEO_DATA_DIR!, 'work', 'evidence', workerWorkKey(root)),
  });

  function setup(label: string) {
    const run = realpathSync(mkdtempSync(join(tmpdir(), `worker-folders-${label}-`)));
    runs.push(run);
    process.env.HYPERNEO_DATA_DIR = join(run, 'data');
    process.env.HYPERNEO_WORKER_ROOT = join(run, 'worker-root');
    const parent = createPushedWorkerRepo(run);
    const workers = join(run, 'workers');
    const folder = join(workers, 'worker');
    const sibling = join(workers, 'sibling');
    parent.git('worktree', 'add', '--detach', folder, 'HEAD');
    for (const root of [folder, sibling]) {
      const places = locationsWithLegacyEvidence(root);
      for (const place of [places.builds, places.scratch, places.ghConfig, places.evidence]) {
        mkdirSync(place, { recursive: true });
        writeFileSync(join(place, 'synthetic'), 'synthetic');
      }
    }
    return { run, parent, workers, folder, places: locationsWithLegacyEvidence(folder), sibling };
  }

  test('a locked clean legacy worktree stays locked', async () => {
    const { parent, workers, folder } = setup('locked');
    parent.git('worktree', 'lock', folder);
    expect(await cleanupOwnedWorktree(folder, [workers])).toMatchObject({ removed: false });
    expect(existsSync(folder)).toBe(true);
    expect(parent.git('worktree', 'list', '--porcelain')).toContain('\nlocked');
  });

  test('a clean legacy checkout and its sibling retain their work files', async () => {
    const { workers, folder, places, sibling } = setup('clean');
    expect(await cleanupOwnedWorktree(folder, [workers])).toMatchObject({
      directory: folder,
      removed: false,
      reason: expect.stringContaining('Exclusive ownership'),
    });
    const others = locationsWithLegacyEvidence(sibling);
    for (const entry of [places, others])
      for (const place of [entry.builds, entry.scratch, entry.ghConfig, entry.evidence])
        expect(readFileSync(join(place, 'synthetic'), 'utf8')).toBe('synthetic');
  });

  test.each([
    ['only the settings file', {}, 'Exclusive ownership'],
    ['an untracked file', { path: 'draft.txt' }, WORKTREE_UNSAVED[0]],
    ['ignored build output', { path: 'dist/out.js' }, WORKTREE_UNSAVED[0]],
    ['a staged settings file', { stage: true }, WORKTREE_UNSAVED[0]],
    ['an unpushed commit', { commit: true }, WORKTREE_UNSAVED[1]],
  ] as [string, { path?: string; stage?: true; commit?: true }, string][])(
    'a locked worktree with ignored Claude settings and %s reports why it is kept',
    async (_, { path, stage, commit }, reason) => {
      const { parent, workers, folder } = setup('settings');
      writeFileSync(
        join(parent.git('rev-parse', '--absolute-git-dir').trim(), 'info/exclude'),
        '.claude/settings.local.json\ndist/\n'
      );
      const settings = '.claude/settings.local.json';
      for (const file of [settings, ...(path ? [path] : [])]) {
        mkdirSync(dirname(join(folder, file)), { recursive: true });
        writeFileSync(join(folder, file), '{}');
      }
      if (stage) parent.git('-C', folder, 'add', '-f', settings);
      if (commit) parent.git('-C', folder, 'commit', '--allow-empty', '-m', 'local commit');
      parent.git('worktree', 'lock', folder);
      expect(
        await cleanupOwnedWorktree(folder, [workers], { protection: async () => undefined })
      ).toMatchObject({ removed: false, reason: expect.stringContaining(reason) });
      expect(existsSync(join(folder, path ?? settings))).toBe(true);
    }
  );

  test.each(['dirty', 'unpushed'] as const)(
    'a locked %s worktree keeps its lock and work folders',
    async (state) => {
      const { parent, workers, folder, places } = setup('retained');
      parent.git('worktree', 'lock', folder);
      if (state === 'dirty') writeFileSync(join(folder, 'unsaved'), 'local work');
      else parent.git('-C', folder, 'commit', '--allow-empty', '-m', 'local commit');
      expect(await cleanupOwnedWorktree(folder, [workers])).toMatchObject({
        directory: folder,
        removed: false,
      });
      expect(parent.git('worktree', 'list', '--porcelain')).toContain('\nlocked');
      for (const place of [places.builds, places.scratch, places.ghConfig])
        expect(readFileSync(join(place, 'synthetic'), 'utf8')).toBe('synthetic');
    }
  );

  test('a missing checkout keeps a symlink in place without touching its target', async () => {
    const { run, parent, workers, folder, places } = setup('linked');
    parent.git('worktree', 'remove', folder);
    const outside = join(run, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'kept'), 'kept');
    rmSync(places.builds, { recursive: true, force: true });
    symlinkSync(outside, places.builds);
    expect(await cleanupOwnedWorktree(folder, [workers])).toMatchObject({ removed: true });
    expect(existsSync(places.builds)).toBe(true);
    expect(readFileSync(join(outside, 'kept'), 'utf8')).toBe('kept');
  });

  test('a linked parent folder never leads cleanup into evidence', async () => {
    const { parent, workers, folder, places } = setup('parent-linked');
    parent.git('worktree', 'remove', folder);
    const buildsParent = dirname(places.builds);
    rmSync(buildsParent, { recursive: true, force: true });
    symlinkSync(dirname(places.evidence), buildsParent);
    expect(await cleanupOwnedWorktree(folder, [workers])).toMatchObject({ removed: true });
    expect(readFileSync(join(places.evidence, 'synthetic'), 'utf8')).toBe('synthetic');
    expect(existsSync(places.scratch)).toBe(true);
    expect(existsSync(places.ghConfig)).toBe(true);
  });
});

describe('cleanup of a worker folder HyperNeo made', () => {
  const priorDataDir = process.env.HYPERNEO_DATA_DIR;
  const priorWorkerRoot = process.env.HYPERNEO_WORKER_ROOT;
  const priorPath = process.env.PATH;
  afterEach(() => {
    process.env.HYPERNEO_DATA_DIR = priorDataDir;
    process.env.HYPERNEO_WORKER_ROOT = priorWorkerRoot;
    process.env.PATH = priorPath;
  });

  function setup(protection: () => string | undefined = () => undefined, legacyRoot = false) {
    const run = realpathSync(mkdtempSync(join(tmpdir(), 'worker-exclusive-')));
    runs.push(run);
    process.env.HYPERNEO_DATA_DIR = join(run, 'data');
    process.env.HYPERNEO_WORKER_ROOT = join(run, 'worker-root');
    const parent = createPushedWorkerRepo(run);
    writeFileSync(join(parent.git('rev-parse', '--absolute-git-dir'), 'info/exclude'), 'dist/\n');
    const root = legacyRoot ? join(run, 'data', 'worktrees', 'exclusive') : exclusiveWorkerRoot();
    mkdirSync(root, { recursive: true });
    const folder = join(root, 'worker');
    parent.git('worktree', 'add', '-b', 'session/worker', folder, 'HEAD');
    const { dev, ino } = lstatSync(folder, { bigint: true });
    const clean = () =>
      cleanupOwnedWorktree(folder, [root], {
        protection: async () => protection(),
        exclusive: { folder, identity: `${dev}:${ino}` },
      });
    const calls = join(run, 'git-calls');
    const wrapGit = (script = '') => {
      const bin = join(run, 'bin');
      mkdirSync(bin);
      writeFileSync(
        join(bin, 'git'),
        `#!/bin/sh\nPATH='${priorPath}'\necho "$*" >> '${calls}'\n${script}\nexec git "$@"\n`,
        { mode: 0o755 }
      );
      process.env.PATH = `${bin}:${priorPath}`;
    };
    return {
      folder,
      clean,
      calls,
      wrapGit,
      admin: join(parent.git('rev-parse', '--absolute-git-dir'), 'worktrees/worker'),
    };
  }

  async function watchLists<T>(run: () => Promise<T>, listed: (path: unknown) => void): Promise<T> {
    const list = fs.promises.readdir;
    const spy = spyOn(fs.promises, 'readdir').mockImplementation((async (
      ...input: Parameters<typeof list>
    ) => {
      const entries = await list(...input);
      listed(input[0]);
      return entries;
    }) as typeof list);
    syncBuiltinESMExports();
    try {
      return await run();
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  }

  test('a folder with build output is kept before its directories and history are read', async () => {
    const { folder, clean, calls, wrapGit } = setup();
    mkdirSync(join(folder, 'dist'));
    writeFileSync(join(folder, 'dist', 'out.js'), 'built');
    wrapGit();
    const listed: unknown[] = [];
    const result = await watchLists(clean, (path) => listed.push(path));
    expect(result).toEqual({ directory: folder, removed: false, reason: WORKTREE_UNSAVED[0] });
    expect(listed).not.toContain(folder);
    const commands = readFileSync(calls, 'utf8');
    expect(commands).toContain('status');
    expect(commands).not.toContain('ls-files -v');
  });

  test('a file written while the folder is walked one last time keeps the folder', async () => {
    const { folder, clean } = setup();
    let walks = 0;
    const result = await watchLists(clean, (path) => {
      if (path === folder && ++walks === 2) writeFileSync(join(folder, 'notes.txt'), 'unsaved');
    });
    expect(result).toEqual({ directory: folder, removed: false, reason: WORKTREE_UNSAVED[0] });
    expect(readFileSync(join(folder, 'notes.txt'), 'utf8')).toBe('unsaved');
  });

  test('a commit made and undone during the last checks keeps the folder', async () => {
    const { folder, clean, calls, wrapGit } = setup();
    wrapGit(`case "$*" in *"status --porcelain"*)
  if [ "$(grep -c 'status --porcelain' '${calls}')" = 2 ]; then
    cd '${folder}'
    late=$(git -c user.name=T -c user.email=t@example.com commit-tree 'HEAD^{tree}' -p HEAD -m late)
    git -c user.name=T -c user.email=t@example.com update-ref HEAD "$late"
    git -c user.name=T -c user.email=t@example.com update-ref HEAD "$late~1"
  fi;;
esac`);
    expect(await clean()).toEqual({
      directory: folder,
      removed: false,
      reason: WORKTREE_UNSAVED[1],
    });
    expect(existsSync(folder)).toBe(true);
  });

  test('a folder another session takes during the last checks is busy, not unsaved', async () => {
    let asked = 0;
    const { folder, clean, admin, wrapGit } = setup(() =>
      ++asked === 2 ? WORKTREE_REFERENCED : undefined
    );
    wrapGit(`case "$*" in *update-ref*) touch '${join(admin, 'index.lock')}';; esac`);
    expect(await clean()).toEqual({
      directory: folder,
      removed: false,
      reason: WORKTREE_REFERENCED,
    });
    expect(existsSync(join(admin, 'index.lock'))).toBe(true);
  });

  test('a clean folder is removed, and one with an empty leftover directory is kept', async () => {
    const { folder, clean } = setup();
    const empty = join(folder, 'notes');
    mkdirSync(empty);
    expect(await clean()).toMatchObject({ removed: false, reason: WORKTREE_UNSAVED[0] });
    rmSync(empty, { recursive: true });
    expect(await clean()).toEqual({ directory: folder, removed: true });
    expect(existsSync(folder)).toBe(false);
  });

  test('a clean folder left under the legacy data-root exclusive is still removed', async () => {
    const { folder, clean } = setup(undefined, true);
    expect(isExclusiveWorkerPath(folder)).toBe(true);
    expect(await clean()).toEqual({ directory: folder, removed: true });
    expect(existsSync(folder)).toBe(false);
  });
});

describe('procFolderInUse', () => {
  const uid = process.getuid?.() ?? 0;
  const failure = (code: string) => Object.assign(new Error(code), { code });
  type Pid = { uid?: number; statUid?: number; status?: string | Error; cwd: string | Error };
  const proc = (pids: Record<string, Pid>) => {
    const pid = (path: string) => pids[path.split('/')[2]];
    return {
      readdir: async () => ['self', ...Object.keys(pids)],
      stat: async (path: string) => ({ uid: pid(path)?.statUid ?? pid(path)?.uid ?? uid }),
      readFile: async (path: string) => {
        const entry = pid(path);
        if (!entry) throw failure('ENOENT');
        if (entry.status instanceof Error) throw entry.status;
        const id = entry.uid ?? uid;
        return entry.status ?? `Name:\tworker\nUid:\t${id}\t${id}\t${id}\t${id}\n`;
      },
      readlink: async (path: string) => {
        const cwd = pid(path)?.cwd;
        if (cwd instanceof Error || cwd === undefined) throw cwd ?? failure('ENOENT');
        return cwd;
      },
    };
  };

  test('finds an own process whose working folder is inside', async () => {
    expect(await procFolderInUse('/w', proc({ '1': { cwd: '/w/sub' } }))).toBe(true);
    expect(await procFolderInUse('/w', proc({ '1': { cwd: '/wx' } }))).toBe(false);
  });

  test('keeps the folder when an own process cwd cannot be read', async () => {
    for (const code of ['EACCES', 'EPERM', 'EIO'])
      expect(await procFolderInUse('/w', proc({ '1': { cwd: failure(code) } }))).toBe(true);
  });

  test('keeps the folder for a non-dumpable own process that /proc shows as root', async () => {
    expect(await procFolderInUse('/w', proc({ '1': { statUid: 0, cwd: failure('EACCES') } }))).toBe(
      true
    );
  });

  test('keeps the folder when a process owner cannot be read', async () => {
    expect(
      await procFolderInUse('/w', proc({ '1': { status: failure('EACCES'), cwd: '/wx' } }))
    ).toBe(true);
    expect(
      await procFolderInUse('/w', proc({ '1': { status: 'Name:\tworker\n', cwd: '/wx' } }))
    ).toBe(true);
  });

  test('ignores only a process that is gone', async () => {
    for (const code of ['ENOENT', 'ESRCH'])
      expect(await procFolderInUse('/w', proc({ '1': { cwd: failure(code) } }))).toBe(false);
    expect(
      await procFolderInUse('/w', proc({ '1': { status: failure('ESRCH'), cwd: '/w' } }))
    ).toBe(false);
  });

  test('keeps the folder for a process the user started that runs as root, like sudo', async () => {
    const sudo = `Uid:\t${uid}\t0\t0\t0\n`;
    expect(await procFolderInUse('/w', proc({ '1': { status: sudo, cwd: '/w/sub' } }))).toBe(true);
    expect(
      await procFolderInUse('/w', proc({ '1': { status: sudo, cwd: failure('EACCES') } }))
    ).toBe(true);
    expect(await procFolderInUse('/w', proc({ '1': { status: sudo, cwd: '/wx' } }))).toBe(false);
  });

  test('keeps the folder for a setuid process that runs as the user', async () => {
    const setuid = `Uid:\t${uid + 1}\t${uid}\t${uid}\t${uid}\n`;
    expect(await procFolderInUse('/w', proc({ '1': { status: setuid, cwd: '/w' } }))).toBe(true);
    expect(
      await procFolderInUse('/w', proc({ '1': { status: setuid, cwd: failure('EACCES') } }))
    ).toBe(true);
  });

  test('skips processes of other users', async () => {
    expect(
      await procFolderInUse('/w', proc({ '1': { uid: uid + 1, cwd: failure('EACCES') } }))
    ).toBe(false);
  });
});
