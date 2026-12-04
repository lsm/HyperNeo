import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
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

describe('archive removes the worker work folders', () => {
  const priorDataDir = process.env.HYPERNEO_DATA_DIR;
  afterEach(() => {
    process.env.HYPERNEO_DATA_DIR = priorDataDir;
  });

  const locationsWithLegacyEvidence = (root: string) => ({
    ...workerWorkLocations(root),
    evidence: join(process.env.HYPERNEO_DATA_DIR!, 'work', 'evidence', workerWorkKey(root)),
  });

  function setup(label: string) {
    const run = realpathSync(mkdtempSync(join(tmpdir(), `worker-folders-${label}-`)));
    runs.push(run);
    process.env.HYPERNEO_DATA_DIR = join(run, 'data');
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

  test('a locked clean worktree is removed', async () => {
    const { parent, workers, folder } = setup('locked');
    parent.git('worktree', 'lock', folder);
    expect(await cleanupOwnedWorktree(folder, [workers])).toMatchObject({ removed: true });
    expect(existsSync(folder)).toBe(false);
  });

  test('a removed worktree takes its builds, scratch and gh-config folders with it', async () => {
    const { workers, folder, places, sibling } = setup('removed');
    expect(await cleanupOwnedWorktree(folder, [workers])).toEqual({
      directory: folder,
      removed: true,
    });
    expect(existsSync(places.builds)).toBe(false);
    expect(existsSync(places.scratch)).toBe(false);
    expect(existsSync(places.ghConfig)).toBe(false);
    expect(readFileSync(join(places.evidence, 'synthetic'), 'utf8')).toBe('synthetic');
    const others = locationsWithLegacyEvidence(sibling);
    for (const place of [others.builds, others.scratch, others.ghConfig, others.evidence])
      expect(readFileSync(join(place, 'synthetic'), 'utf8')).toBe('synthetic');
    expect(await cleanupOwnedWorktree(folder, [workers])).toEqual({
      directory: folder,
      removed: true,
    });
  });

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

  test('a linked work folder is unlinked without touching its target', async () => {
    const { run, workers, folder, places } = setup('linked');
    const outside = join(run, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'kept'), 'kept');
    rmSync(places.builds, { recursive: true, force: true });
    symlinkSync(outside, places.builds);
    expect(await cleanupOwnedWorktree(folder, [workers])).toMatchObject({ removed: true });
    expect(existsSync(places.builds)).toBe(false);
    expect(readFileSync(join(outside, 'kept'), 'utf8')).toBe('kept');
  });

  test('a linked parent folder never leads cleanup into evidence', async () => {
    const { workers, folder, places } = setup('parent-linked');
    const buildsParent = dirname(places.builds);
    rmSync(buildsParent, { recursive: true, force: true });
    symlinkSync(dirname(places.evidence), buildsParent);
    expect(await cleanupOwnedWorktree(folder, [workers])).toMatchObject({ removed: true });
    expect(readFileSync(join(places.evidence, 'synthetic'), 'utf8')).toBe('synthetic');
    expect(existsSync(places.scratch)).toBe(false);
    expect(existsSync(places.ghConfig)).toBe(false);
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
