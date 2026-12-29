import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { vi } from 'vitest';
import {
  encodeRepoPath,
  getProjectShortKey,
  getWorktreeBaseDir,
} from '../../../../src/lib/worktree-path-utils';

const mocks = vi.hoisted(() => ({
  existsSync: vi.fn(),
  mkdir: vi.fn(),
  rename: vi.fn(),
  writeFile: vi.fn(),
  readFile: vi.fn(),
}));

function passthrough<Args extends unknown[], R>(
  mockFn: ReturnType<typeof vi.fn>,
  real: (...args: Args) => R
): (...args: Args) => R {
  return (...args: Args) =>
    mockFn.getMockImplementation() ? (mockFn as (...args: Args) => R)(...args) : real(...args);
}

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    access: (path: string) => {
      if (!mocks.existsSync.getMockImplementation()) return actual.access(path);
      return mocks.existsSync(path) ? Promise.resolve() : Promise.reject(new Error('ENOENT'));
    },
    mkdir: passthrough(mocks.mkdir, actual.mkdir),
    rename: passthrough(mocks.rename, actual.rename),
    writeFile: passthrough(mocks.writeFile, actual.writeFile),
    readFile: passthrough(mocks.readFile, actual.readFile),
  };
});

describe('worktree-path-utils', () => {
  let existsSyncResults: Map<string, boolean>;
  const existsSyncSpy = mocks.existsSync;
  const mkdirSpy = mocks.mkdir;
  const writeFileSpy = mocks.writeFile;
  const readFileSpy = mocks.readFile;

  beforeEach(() => {
    existsSyncResults = new Map();

    existsSyncSpy.mockImplementation((path) => {
      return existsSyncResults.get(path as string) ?? false;
    });

    mkdirSpy.mockResolvedValue(undefined);
    mocks.rename.mockResolvedValue(undefined);
    writeFileSpy.mockResolvedValue(undefined);
    readFileSpy.mockResolvedValue('/test/repo');
    vi.stubEnv('HOME', '/home/testuser');
  });

  afterEach(() => {
    existsSyncSpy.mockReset();
    mkdirSpy.mockReset();
    writeFileSpy.mockReset();
    mocks.rename.mockReset();
    readFileSpy.mockReset();
    vi.unstubAllEnvs();
  });

  describe('encodeRepoPath', () => {
    test('encodes absolute Unix paths', () => {
      expect(encodeRepoPath('/Users/alice/project')).toBe('-Users-alice-project');
    });

    test('encodes deep paths', () => {
      expect(encodeRepoPath('/home/john_doe/my_project')).toBe('-home-john_doe-my_project');
    });

    test('handles non-absolute paths', () => {
      expect(encodeRepoPath('relative/path')).toBe('-relative-path');
    });

    test('handles Windows-style paths', () => {
      expect(encodeRepoPath('C:\\Users\\alice\\project')).toBe('-C:-Users-alice-project');
    });
  });

  describe('getProjectShortKey', () => {
    test('produces deterministic output for the same path', () => {
      const path = '/Users/alice/code/my-project';
      expect(getProjectShortKey(path)).toBe(getProjectShortKey(path));
    });

    test('produces short key with 8-char hex suffix', () => {
      const key = getProjectShortKey('/Users/alice/code/my-project');
      expect(key).toMatch(/^my-project-[0-9a-f]{8}$/);
    });

    test('sanitizes special characters in basename', () => {
      const key = getProjectShortKey('/Users/alice/some.weird path/my@project!');
      expect(key).toMatch(/^my-project--[0-9a-f]{8}$/);
    });

    test('different paths produce different keys', () => {
      const key1 = getProjectShortKey('/Users/alice/project-a');
      const key2 = getProjectShortKey('/Users/bob/project-a');
      expect(key1).not.toBe(key2);
    });

    test('produces a valid key even when basename is all special chars', () => {
      const key = getProjectShortKey('/path/...');
      expect(key).toMatch(/^----[0-9a-f]{8}$/);
    });
  });

  describe('getWorktreeBaseDir', () => {
    test('creates project dir and sentinel on first use', async () => {
      const repoPath = '/Users/alice/my-app';
      const shortKey = getProjectShortKey(repoPath);

      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}`, false);

      const result = await getWorktreeBaseDir(repoPath);

      expect(result).toBe(`/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees`);
      expect(mkdirSpy).toHaveBeenCalledWith(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}`,
        {
          recursive: true,
        }
      );
      expect(writeFileSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`
        ),
        repoPath,
        expect.objectContaining({ flag: 'wx' })
      );
      expect(mocks.rename).toHaveBeenCalledWith(
        expect.any(String),
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`
      );
    });

    test('returns same path when sentinel matches (same repo)', async () => {
      const repoPath = '/Users/bob/cool-lib';
      const shortKey = getProjectShortKey(repoPath);

      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}`, true);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`,
        true
      );
      readFileSpy.mockResolvedValue(repoPath);

      const result = await getWorktreeBaseDir(repoPath);

      expect(result).toBe(`/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees`);
    });

    test('falls back to encoded path on collision', async () => {
      const repoPath = '/Users/carol/projects/app';
      const shortKey = getProjectShortKey(repoPath);
      const otherPath = '/Users/dave/different-repo';

      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}`, true);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`,
        true
      );
      readFileSpy.mockResolvedValue(otherPath);

      const collisions: string[] = [];
      const result = await getWorktreeBaseDir(repoPath, (msg) => collisions.push(msg));

      const encoded = encodeRepoPath(repoPath);
      expect(result).toBe(`/home/testuser/HyperNeo/Workers/projects/${encoded}/worktrees`);
      expect(collisions.length).toBe(1);
      expect(collisions[0]).toContain('collision');
      expect(mkdirSpy).toHaveBeenCalledWith(`/home/testuser/HyperNeo/Workers/projects/${encoded}`, {
        recursive: true,
      });
      expect(writeFileSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `/home/testuser/HyperNeo/Workers/projects/${encoded}/.hyperneo-repo-root`
        ),
        repoPath,
        expect.objectContaining({ flag: 'wx' })
      );
      expect(mocks.rename).toHaveBeenCalledWith(
        expect.any(String),
        `/home/testuser/HyperNeo/Workers/projects/${encoded}/.hyperneo-repo-root`
      );
    });

    test('writes sentinel when dir exists but no sentinel (legacy)', async () => {
      const repoPath = '/Users/legacy/app';
      const shortKey = getProjectShortKey(repoPath);

      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}`, true);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`,
        false
      );

      const result = await getWorktreeBaseDir(repoPath);

      expect(result).toBe(`/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees`);
      expect(writeFileSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`
        ),
        repoPath,
        expect.objectContaining({ flag: 'wx' })
      );
      expect(mocks.rename).toHaveBeenCalledWith(
        expect.any(String),
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`
      );
    });

    test('respects TEST_WORKTREE_BASE_DIR env var', async () => {
      const repoPath = '/test/repo';
      const shortKey = getProjectShortKey(repoPath);

      process.env.TEST_WORKTREE_BASE_DIR = '/tmp/test-worktrees';
      existsSyncResults.set(`/tmp/test-worktrees/${shortKey}`, false);

      const result = await getWorktreeBaseDir(repoPath);

      expect(result).toBe(`/tmp/test-worktrees/${shortKey}/worktrees`);
      delete process.env.TEST_WORKTREE_BASE_DIR;
    });
  });
});
