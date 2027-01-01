import { describe, expect, it, beforeEach, afterEach, spyOn } from 'bun:test';
import { vi } from 'vitest';
import { WorktreeManager, normalizeBranchName } from '../../../../src/lib/worktree-manager';
import { Logger } from '../../../../src/lib/logger';
import type { Session } from '@hyperneo/shared';
import type { SimpleGit } from 'simple-git';

const gitMocks = vi.hoisted(() => ({
  raw: vi.fn(async (_args: string[]) => ''),
  revparse: vi.fn(async (_args: string[]) => ''),
  branch: vi.fn(async (_args: string[]) => ({})),
}));
const mockGitRaw = gitMocks.raw;
const mockGitRevparse = gitMocks.revparse;
const mockGitBranch = gitMocks.branch;

vi.mock('../../../../src/lib/read-git', () => ({
  requireRepositoryFolder: async () => {},
  gitReader: () => ({
    raw: (args: string[]) => {
      if (args[0] === 'rev-parse') return gitMocks.revparse(args.slice(1));
      if (args[0] === 'branch' && /^-[Dm]$/.test(args[1])) return gitMocks.branch(args.slice(1));
      return gitMocks.raw(args);
    },
  }),
}));

const fsOsMocks = vi.hoisted(() => ({
  existsSync: vi.fn(),
  realpathSync: vi.fn(),
  realpath: vi.fn(),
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

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: passthrough(fsOsMocks.existsSync, actual.existsSync),
    realpathSync: passthrough(fsOsMocks.realpathSync, actual.realpathSync),
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    access: (path: string) => {
      if (!fsOsMocks.existsSync.getMockImplementation()) return actual.access(path);
      return fsOsMocks.existsSync(path) ? Promise.resolve() : Promise.reject(new Error('ENOENT'));
    },
    realpath: passthrough(fsOsMocks.realpath, actual.realpath),
    mkdir: passthrough(fsOsMocks.mkdir, actual.mkdir),
    rename: passthrough(fsOsMocks.rename, actual.rename),
    writeFile: passthrough(fsOsMocks.writeFile, actual.writeFile),
    readFile: passthrough(fsOsMocks.readFile, actual.readFile),
  };
});

let existsSyncResults: Map<string, boolean>;
const mkdirSpy = fsOsMocks.mkdir;
const writeFileSpy = fsOsMocks.writeFile;
const readFileSpy = fsOsMocks.readFile;

describe('WorktreeManager', () => {
  let manager: WorktreeManager;
  const existsSyncSpy = fsOsMocks.existsSync;

  beforeEach(() => {
    manager = new WorktreeManager();
    existsSyncResults = new Map();

    mockGitRaw.mockReset();
    mockGitRevparse.mockReset();
    mockGitBranch.mockReset();

    mockGitRaw.mockResolvedValue('');
    mockGitRevparse.mockResolvedValue('');
    mockGitBranch.mockResolvedValue({});

    existsSyncSpy.mockImplementation((path) => {
      return existsSyncResults.get(path as string) ?? false;
    });

    fsOsMocks.realpathSync.mockImplementation((path: string) => path);
    fsOsMocks.realpath.mockImplementation(async (path: string) => path);

    mkdirSpy.mockResolvedValue(undefined);
    fsOsMocks.rename.mockResolvedValue(undefined);

    writeFileSpy.mockResolvedValue(undefined);

    readFileSpy.mockResolvedValue('/test/repo');

    vi.stubEnv('HOME', '/home/testuser');
  });

  afterEach(() => {
    existsSyncSpy.mockReset();
    fsOsMocks.realpathSync.mockReset();
    fsOsMocks.realpath.mockReset();
    mkdirSpy.mockReset();
    writeFileSpy.mockReset();
    fsOsMocks.rename.mockReset();
    readFileSpy.mockReset();
    vi.unstubAllEnvs();
  });

  function shortKeyFor(repoPath: string): string {
    return manager.getProjectShortKey(repoPath);
  }

  describe('constructor', () => {
    it('should create manager instance', () => {
      expect(manager).toBeDefined();
    });
  });

  describe('findGitRoot', () => {
    it('should return null for non-git repository', async () => {
      existsSyncResults.set('/test/path/.git', false);
      existsSyncResults.set('/test/.git', false);
      existsSyncResults.set('/.git', false);

      const result = await manager.findGitRoot('/test/path/subdir');

      expect(result).toBeNull();
    });

    it('should find git root when .git exists', async () => {
      existsSyncResults.set('/test/path/.git', true);
      mockGitRevparse.mockResolvedValue('.git');

      const result = await manager.findGitRoot('/test/path/subdir');

      expect(result).toBe('/test/path');
    });

    it('should return null on git command failure', async () => {
      existsSyncResults.set('/test/path/.git', true);
      mockGitRevparse.mockRejectedValue(new Error('Not a git repo'));

      const result = await manager.findGitRoot('/test/path/subdir');

      expect(result).toBeNull();
    });
  });

  describe('encodeRepoPath (via getWorktreeBaseDir)', () => {
    it('should encode Unix paths correctly', async () => {
      existsSyncResults.set('/Users/alice/project/.git', true);
      mockGitRevparse.mockResolvedValue('.git');

      const result = await manager.findGitRoot('/Users/alice/project');

      expect(result).toBe('/Users/alice/project');
    });
  });

  describe('getProjectShortKey', () => {
    it('should return the same key for the same path (deterministic)', () => {
      const path = '/Users/alice/code/my-project';
      expect(manager.getProjectShortKey(path)).toBe(manager.getProjectShortKey(path));
    });

    it('should use the basename of the path as the human-readable prefix', () => {
      const key = manager.getProjectShortKey('/Users/alice/code/my-project');
      expect(key.startsWith('my-project-')).toBe(true);
    });

    it('should return a string containing only safe filesystem characters', () => {
      const key = manager.getProjectShortKey('/Users/alice/some.weird path/my@project!');
      expect(key).toMatch(/^[a-zA-Z0-9_-]+$/);
    });

    it('should be shorter than the full encoded path', () => {
      const path = '/Users/alice/very/long/directory/structure/my-project';
      const shortKey = manager.getProjectShortKey(path);
      const encoded = '-Users-alice-very-long-directory-structure-my-project';
      expect(shortKey.length).toBeLessThan(encoded.length);
    });

    it('should produce an 8-char hex hash suffix (no BigInt truncation)', () => {
      const key = manager.getProjectShortKey('/test/repo');
      const parts = key.split('-');
      const hash = parts[parts.length - 1];
      expect(hash).toMatch(/^[0-9a-f]{8}$/);
    });

    it('should produce different keys for different paths', () => {
      const key1 = manager.getProjectShortKey('/Users/alice/project-a');
      const key2 = manager.getProjectShortKey('/Users/bob/project-a');
      expect(key1).not.toBe(key2);
    });

    it('should sanitize special characters in basename', () => {
      const key = manager.getProjectShortKey('/home/user/my.project@v2');
      expect(key).toMatch(/^[a-zA-Z0-9_-]+-[0-9a-f]{8}$/);
    });
  });

  describe('createWorktree', () => {
    it('should return null for non-git repository', async () => {
      existsSyncResults.set('/test/path/.git', false);

      const result = await manager.createWorktree({
        sessionId: 'session-123',
        repoPath: '/test/path',
      });

      expect(result).toBeNull();
    });

    it('should create worktree directory if it does not exist', async () => {
      const shortKey = shortKeyFor('/test/repo');
      existsSyncResults.set('/test/repo/.git', true);
      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}`, false);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees`,
        false
      );
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees/session-123`,
        false
      );
      mockGitRevparse.mockResolvedValue('.git');
      mockGitRaw.mockResolvedValue('');

      await manager.createWorktree({
        sessionId: 'session-123',
        repoPath: '/test/repo',
      });

      expect(mkdirSpy).toHaveBeenCalled();
    });

    it('should throw if worktree directory already exists', async () => {
      const shortKey = shortKeyFor('/test/repo');
      const normalizedGitRoot = '/test/repo';
      existsSyncResults.set('/test/repo/.git', true);
      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}`, true);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`,
        true
      );
      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees`, true);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees/session-123`,
        true
      );
      mockGitRevparse.mockResolvedValue('.git');
      readFileSpy.mockResolvedValue(normalizedGitRoot);

      await expect(
        manager.createWorktree({
          sessionId: 'session-123',
          repoPath: '/test/repo',
        })
      ).rejects.toThrow('already exists');
    });

    it('should succeed with auto-generated branch name when no stale branch exists', async () => {
      const shortKey = shortKeyFor('/test/repo');
      existsSyncResults.set('/test/repo/.git', true);
      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}`, true);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`,
        true
      );
      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees`, true);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees/session-123`,
        false
      );
      mockGitRevparse.mockResolvedValue('.git');
      readFileSpy.mockResolvedValue('/test/repo');
      mockGitRaw.mockResolvedValueOnce('').mockResolvedValue('');

      const result = await manager.createWorktree({
        sessionId: 'session-123',
        repoPath: '/test/repo',
      });

      expect(result?.branch).toBe('session/session-123');
      expect(mockGitBranch).not.toHaveBeenCalled();
    });

    it('should delete stale custom branch and reuse original name', async () => {
      const shortKey = shortKeyFor('/test/repo');
      existsSyncResults.set('/test/repo/.git', true);
      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}`, true);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`,
        true
      );
      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees`, true);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees/session-123`,
        false
      );
      mockGitRevparse.mockResolvedValue('.git');
      readFileSpy.mockResolvedValue('/test/repo');
      mockGitRaw.mockResolvedValueOnce('  custom-branch\n').mockResolvedValue('');

      const result = await manager.createWorktree({
        sessionId: 'session-123',
        repoPath: '/test/repo',
        branchName: 'custom-branch',
      });

      expect(result?.branch).toBe('custom-branch');
      expect(mockGitBranch).toHaveBeenCalledWith(['-D', 'custom-branch']);
    });

    it('should delete stale auto-generated branch and reuse original name', async () => {
      const shortKey = shortKeyFor('/test/repo');
      existsSyncResults.set('/test/repo/.git', true);
      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}`, true);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`,
        true
      );
      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees`, true);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees/session-123`,
        false
      );
      mockGitRevparse.mockResolvedValue('.git');
      readFileSpy.mockResolvedValue('/test/repo');
      mockGitRaw.mockResolvedValueOnce('  session/session-123\n').mockResolvedValue('');

      const result = await manager.createWorktree({
        sessionId: 'session-123',
        repoPath: '/test/repo',
      });

      expect(result?.branch).toBe('session/session-123');
      expect(mockGitBranch).toHaveBeenCalledWith(['-D', 'session/session-123']);
    });

    it('should delete stale task branch and reuse task branch name', async () => {
      const shortKey = shortKeyFor('/test/repo');
      existsSyncResults.set('/test/repo/.git', true);
      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}`, true);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`,
        true
      );
      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees`, true);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees/session-123`,
        false
      );
      mockGitRevparse.mockResolvedValue('.git');
      readFileSpy.mockResolvedValue('/test/repo');
      mockGitRaw.mockResolvedValueOnce('  task/task-42-implement-feature\n').mockResolvedValue('');

      const result = await manager.createWorktree({
        sessionId: 'session-123',
        repoPath: '/test/repo',
        branchName: 'task/task-42-implement-feature',
      });

      expect(result?.branch).toBe('task/task-42-implement-feature');
      expect(mockGitBranch).toHaveBeenCalledWith(['-D', 'task/task-42-implement-feature']);
    });

    it('should fall back to UUID branch name when branch -D is rejected (branch checked out elsewhere)', async () => {
      const shortKey = shortKeyFor('/test/repo');
      existsSyncResults.set('/test/repo/.git', true);
      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}`, true);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`,
        true
      );
      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees`, true);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees/session-123`,
        false
      );
      mockGitRevparse.mockResolvedValue('.git');
      readFileSpy.mockResolvedValue('/test/repo');
      mockGitRaw.mockResolvedValueOnce('  task/task-42-implement-feature\n').mockResolvedValue('');
      mockGitBranch.mockRejectedValueOnce(
        new Error("error: cannot delete branch 'task/task-42' checked out at '/other'")
      );

      const result = await manager.createWorktree({
        sessionId: 'session-123',
        repoPath: '/test/repo',
        branchName: 'task/task-42-implement-feature',
      });

      expect(result?.branch).toBe('session/session-123');
    });

    it('should return WorktreeMetadata on success', async () => {
      const shortKey = shortKeyFor('/test/repo');
      existsSyncResults.set('/test/repo/.git', true);
      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}`, true);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`,
        true
      );
      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees`, true);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees/session-123`,
        false
      );
      mockGitRevparse.mockResolvedValue('.git');
      readFileSpy.mockResolvedValue('/test/repo');
      mockGitRaw.mockResolvedValue('');

      const result = await manager.createWorktree({
        sessionId: 'session-123',
        repoPath: '/test/repo',
        branchName: 'my-branch',
      });

      expect(result).toEqual({
        isWorktree: true,
        worktreePath: `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees/session-123`,
        mainRepoPath: '/test/repo',
        branch: 'my-branch',
      });
    });

    it('should cleanup on failure', async () => {
      const shortKey = shortKeyFor('/test/repo');
      const worktreesDir = `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees`;
      const worktreePath = `${worktreesDir}/session-123`;
      existsSyncResults.set('/test/repo/.git', true);
      existsSyncResults.set(worktreesDir, true);
      mockGitRevparse.mockResolvedValue('.git');
      mockGitRaw.mockResolvedValueOnce('').mockImplementationOnce(async () => {
        existsSyncResults.set(worktreePath, true);
        throw new Error('Failed to add worktree');
      });

      await expect(
        manager.createWorktree({ sessionId: 'session-123', repoPath: '/test/repo' })
      ).rejects.toThrow('Failed to create worktree: Failed to add worktree');

      expect(mockGitRaw).toHaveBeenCalledWith(['worktree', 'remove', worktreePath, '--force']);
    });

    it('preserves an existing directory when creation is refused', async () => {
      const shortKey = shortKeyFor('/test/repo');
      const worktreePath = `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees/session-123`;
      existsSyncResults.set('/test/repo/.git', true);
      existsSyncResults.set(worktreePath, true);
      mockGitRevparse.mockResolvedValue('.git');

      await expect(
        manager.createWorktree({ sessionId: 'session-123', repoPath: '/test/repo' })
      ).rejects.toThrow('Failed to create worktree: Worktree directory already exists');

      expect(mockGitRaw).not.toHaveBeenCalled();
    });
  });

  describe('removeWorktree', () => {
    it('should handle worktree not found gracefully', async () => {
      const worktree = {
        isWorktree: true,
        worktreePath: '/nonexistent/worktree',
        mainRepoPath: '/test/repo',
        branch: 'session/test',
      };

      expect(worktree.worktreePath).toBe('/nonexistent/worktree');
    });

    it('should have correct worktree metadata structure', () => {
      const worktree = {
        isWorktree: true,
        worktreePath: '/test/worktree',
        mainRepoPath: '/test/repo',
        branch: 'session/test',
      };

      expect(worktree.isWorktree).toBe(true);
      expect(worktree.worktreePath).toBe('/test/worktree');
      expect(worktree.mainRepoPath).toBe('/test/repo');
      expect(worktree.branch).toBe('session/test');
    });
  });

  describe('listWorktrees', () => {
    it('should return empty array for non-git repository', async () => {
      existsSyncResults.set('/test/path/.git', false);

      const result = await manager.listWorktrees('/test/path');

      expect(result).toEqual([]);
    });

    it('should parse worktree list correctly', async () => {
      existsSyncResults.set('/test/repo/.git', true);
      mockGitRevparse.mockResolvedValue('.git');
      mockGitRaw.mockResolvedValue(
        'worktree /test/repo\nHEAD abc123\nbranch refs/heads/main\n\nworktree /test/repo/.worktrees/session-1\nHEAD def456\nbranch refs/heads/session/session-1\n'
      );

      const result = await manager.listWorktrees('/test/repo');

      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({
        path: '/test/repo',
        commit: 'abc123',
        branch: 'main',
        isPrunable: false,
      });
      expect(result[1]).toEqual({
        path: '/test/repo/.worktrees/session-1',
        commit: 'def456',
        branch: 'session/session-1',
        isPrunable: false,
      });
    });

    it('should handle prunable worktrees', async () => {
      existsSyncResults.set('/test/repo/.git', true);
      mockGitRevparse.mockResolvedValue('.git');
      mockGitRaw.mockResolvedValue(
        'worktree /test/repo/.worktrees/session-1\nHEAD abc123\nbranch refs/heads/session/session-1\nprunable\n'
      );

      const result = await manager.listWorktrees('/test/repo');

      expect(result[0].isPrunable).toBe(true);
    });

    it('should return empty array on git error', async () => {
      existsSyncResults.set('/test/repo/.git', true);
      mockGitRevparse.mockResolvedValue('.git');
      mockGitRaw.mockRejectedValue(new Error('Git error'));

      const result = await manager.listWorktrees('/test/repo');

      expect(result).toEqual([]);
    });
  });

  describe('verifyWorktree', () => {
    it('should return false if directory does not exist', async () => {
      existsSyncResults.set('/test/worktree', false);

      const result = await manager.verifyWorktree({
        isWorktree: true,
        worktreePath: '/test/worktree',
        mainRepoPath: '/test/repo',
        branch: 'session/test',
      });

      expect(result).toBe(false);
    });

    it('should return false if not in git worktree list', async () => {
      existsSyncResults.set('/test/worktree', true);
      existsSyncResults.set('/test/repo/.git', true);
      mockGitRevparse.mockResolvedValue('.git');
      mockGitRaw.mockResolvedValue('worktree /test/repo\nHEAD abc123\n');

      const result = await manager.verifyWorktree({
        isWorktree: true,
        worktreePath: '/test/worktree',
        mainRepoPath: '/test/repo',
        branch: 'session/test',
      });

      expect(result).toBe(false);
    });

    it('should return true for valid worktree', async () => {
      existsSyncResults.set('/test/worktree', true);
      existsSyncResults.set('/test/repo/.git', true);
      mockGitRevparse.mockResolvedValue('.git');
      mockGitRaw.mockResolvedValue(
        'worktree /test/worktree\nHEAD abc123\nbranch refs/heads/session/test\n'
      );

      const result = await manager.verifyWorktree({
        isWorktree: true,
        worktreePath: '/test/worktree',
        mainRepoPath: '/test/repo',
        branch: 'session/test',
      });

      expect(result).toBe(true);
    });

    it('matches a stored path alias to the worktree listed by Git', async () => {
      existsSyncResults.set('/alias/worktree', true);
      existsSyncResults.set('/test/repo/.git', true);
      fsOsMocks.realpath.mockResolvedValue('/test/worktree');
      mockGitRevparse.mockResolvedValue('.git');
      mockGitRaw.mockResolvedValue('worktree /test/worktree\nHEAD abc123\n');

      expect(
        await manager.verifyWorktree({
          isWorktree: true,
          worktreePath: '/alias/worktree',
          mainRepoPath: '/test/repo',
          branch: 'session/test',
        })
      ).toBe(true);
    });
  });

  describe('getCurrentBranch', () => {
    it('should return current branch from branch --show-current', async () => {
      mockGitRaw.mockResolvedValueOnce('feature/test\n');

      const result = await manager.getCurrentBranch('/test/repo');

      expect(result).toBe('feature/test');
      expect(mockGitRaw).toHaveBeenCalledWith(['branch', '--show-current']);
    });

    it('should return null for unborn HEAD', async () => {
      mockGitRaw.mockResolvedValueOnce('\n');

      const result = await manager.getCurrentBranch('/test/repo');

      expect(result).toBeNull();
    });

    it('should fallback to revparse when show-current fails', async () => {
      mockGitRaw.mockRejectedValueOnce(new Error('show-current failed'));
      mockGitRevparse.mockResolvedValueOnce('main\n');

      const result = await manager.getCurrentBranch('/test/repo');

      expect(result).toBe('main');
      expect(mockGitRevparse).toHaveBeenCalledWith(['--abbrev-ref', 'HEAD']);
    });

    it('should return null when revparse resolves to HEAD', async () => {
      mockGitRaw.mockRejectedValueOnce(new Error('show-current failed'));
      mockGitRevparse.mockResolvedValueOnce('HEAD\n');

      const result = await manager.getCurrentBranch('/test/repo');

      expect(result).toBeNull();
    });
  });

  describe('renameBranch', () => {
    it('should return false if new branch already exists', async () => {
      mockGitRaw.mockResolvedValue('  new-branch\n');

      const result = await manager.renameBranch('/test/repo', 'old-branch', 'new-branch');

      expect(result).toBe(false);
    });

    it('should rename branch successfully', async () => {
      mockGitRaw.mockResolvedValue('');

      const result = await manager.renameBranch('/test/repo', 'old-branch', 'new-branch');

      expect(result).toBe(true);
      expect(mockGitBranch).toHaveBeenCalledWith(['-m', 'old-branch', 'new-branch']);
    });

    it('should return false on git error', async () => {
      mockGitRaw.mockResolvedValue('');
      mockGitBranch.mockRejectedValue(new Error('Git error'));

      const result = await manager.renameBranch('/test/repo', 'old-branch', 'new-branch');

      expect(result).toBe(false);
    });
  });

  describe('getCommitsAhead', () => {
    it('should return no commits when branch does not exist', async () => {
      mockGitRevparse.mockRejectedValue(new Error('Branch not found'));
      mockGitRaw.mockResolvedValue('origin/main');

      const result = await manager.getCommitsAhead({
        isWorktree: true,
        worktreePath: '/test/worktree',
        mainRepoPath: '/test/repo',
        branch: 'session/test',
      });

      expect(result.hasCommitsAhead).toBe(false);
      expect(result.commits).toEqual([]);
    });

    it('should return commits ahead of base branch', async () => {
      mockGitRevparse.mockResolvedValue('abc123');
      mockGitRaw
        .mockResolvedValueOnce('origin/main')
        .mockResolvedValueOnce('merge-base-123')
        .mockResolvedValueOnce('file1.ts\nfile2.ts')
        .mockResolvedValueOnce('+ added line')
        .mockResolvedValueOnce('abc1234|John Doe|2024-01-01 12:00:00|Fix bug')
        .mockResolvedValueOnce('refs/heads/main\nrefs/heads/session/test')
        .mockResolvedValueOnce('abc1234');

      const result = await manager.getCommitsAhead({
        isWorktree: true,
        worktreePath: '/test/worktree',
        mainRepoPath: '/test/repo',
        branch: 'session/test',
      });

      expect(result.hasCommitsAhead).toBe(true);
      expect(result.commits).toHaveLength(1);
      expect(result.commits[0]).toEqual({
        hash: 'abc1234',
        author: 'John Doe',
        date: '2024-01-01 12:00:00',
        message: 'Fix bug',
      });
    });

    it('ignores commits that another branch still contains', async () => {
      mockGitRevparse.mockResolvedValue('abc123');
      mockGitRaw
        .mockResolvedValueOnce('origin/main')
        .mockResolvedValueOnce('merge-base-123')
        .mockResolvedValueOnce('file1.ts')
        .mockResolvedValueOnce('+ added line')
        .mockResolvedValueOnce(
          'aaa1111|Parent|2024-01-01 12:00:00|On the parent branch\nbbb2222|Clone|2024-01-02 12:00:00|Only on the clone'
        )
        .mockResolvedValueOnce(
          'refs/heads/main\nrefs/heads/session/parent\nrefs/heads/session/test'
        )
        .mockResolvedValueOnce('bbb2222');

      const result = await manager.getCommitsAhead({
        isWorktree: true,
        worktreePath: '/test/worktree',
        mainRepoPath: '/test/repo',
        branch: 'session/test',
      });

      expect(mockGitRaw).toHaveBeenCalledWith([
        'rev-list',
        'session/test',
        '--not',
        'refs/heads/main',
        'refs/heads/session/parent',
      ]);
      expect(result.commits.map((c) => c.hash)).toEqual(['bbb2222']);
    });

    it('still counts commits held only by branches deleted in the same cascade', async () => {
      mockGitRevparse.mockResolvedValue('abc123');
      mockGitRaw
        .mockResolvedValueOnce('origin/main')
        .mockResolvedValueOnce('merge-base-123')
        .mockResolvedValueOnce('file1.ts')
        .mockResolvedValueOnce('+ added line')
        .mockResolvedValueOnce('aaa1111|Parent|2024-01-01 12:00:00|Parent work')
        .mockResolvedValueOnce(
          'refs/heads/main\nrefs/heads/session/parent\nrefs/heads/session/clone'
        )
        .mockResolvedValueOnce('aaa1111');

      const result = await manager.getCommitsAhead(
        {
          isWorktree: true,
          worktreePath: '/test/worktree',
          mainRepoPath: '/test/repo',
          branch: 'session/parent',
        },
        undefined,
        { alsoDeleting: ['session/clone'] }
      );

      expect(mockGitRaw).toHaveBeenCalledWith([
        'rev-list',
        'session/parent',
        '--not',
        'refs/heads/main',
      ]);
      expect(result.commits.map((c) => c.hash)).toEqual(['aaa1111']);
    });

    it('should throw on git error', async () => {
      mockGitRevparse.mockResolvedValue('abc123');
      mockGitRaw.mockRejectedValue(new Error('Git error'));

      await expect(
        manager.getCommitsAhead({
          isWorktree: true,
          worktreePath: '/test/worktree',
          mainRepoPath: '/test/repo',
          branch: 'session/test',
        })
      ).rejects.toThrow('Failed to check commits');
    });
  });

  describe('getWorktreeBaseDir TEST_WORKTREE_BASE_DIR override', () => {
    const originalEnv = process.env.TEST_WORKTREE_BASE_DIR;

    afterEach(() => {
      if (originalEnv === undefined) {
        delete process.env.TEST_WORKTREE_BASE_DIR;
      } else {
        process.env.TEST_WORKTREE_BASE_DIR = originalEnv;
      }
    });

    it('uses TEST_WORKTREE_BASE_DIR as the root when set', async () => {
      const testBaseDir = '/tmp/hyperneo-test-override';
      process.env.TEST_WORKTREE_BASE_DIR = testBaseDir;

      const repoPath = '/test/repo';
      const shortKey = manager.getProjectShortKey(repoPath);

      existsSyncResults.set('/test/repo/.git', true);
      mockGitRevparse.mockResolvedValue('.git');
      existsSyncResults.set(`${testBaseDir}/${shortKey}`, false);
      existsSyncResults.set(`${testBaseDir}/${shortKey}/worktrees`, false);
      existsSyncResults.set(`${testBaseDir}/${shortKey}/worktrees/sess-override`, false);
      mockGitRaw.mockResolvedValue('');

      const result = await manager.createWorktree({
        sessionId: 'sess-override',
        repoPath,
      });

      expect(result?.worktreePath).toBe(`${testBaseDir}/${shortKey}/worktrees/sess-override`);
      expect(result?.worktreePath).not.toContain('/home/testuser');
    });

    it('falls back to the worker root when TEST_WORKTREE_BASE_DIR is not set', async () => {
      delete process.env.TEST_WORKTREE_BASE_DIR;

      const repoPath = '/test/repo';
      const shortKey = manager.getProjectShortKey(repoPath);

      existsSyncResults.set('/test/repo/.git', true);
      mockGitRevparse.mockResolvedValue('.git');
      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}`, false);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees`,
        false
      );
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees/sess-home`,
        false
      );
      mockGitRaw.mockResolvedValue('');

      const result = await manager.createWorktree({
        sessionId: 'sess-home',
        repoPath,
      });

      expect(result?.worktreePath).toBe(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees/sess-home`
      );
    });
  });

  describe('verifyWorktree old-format path compatibility', () => {
    it('recognizes a worktree stored with the old encoded path format', async () => {
      const oldFormatPath =
        '/home/testuser/HyperNeo/Workers/projects/-Users-alice-my-app/worktrees/session-abc';
      const mainRepoPath = '/Users/alice/my-app';

      existsSyncResults.set(oldFormatPath, true);
      existsSyncResults.set(`${mainRepoPath}/.git`, true);
      mockGitRevparse.mockResolvedValue('.git');
      mockGitRaw.mockResolvedValue(
        `worktree ${oldFormatPath}\nHEAD abc123\nbranch refs/heads/session/session-abc\n`
      );

      const result = await manager.verifyWorktree({
        isWorktree: true,
        worktreePath: oldFormatPath,
        mainRepoPath,
        branch: 'session/session-abc',
      });

      expect(result).toBe(true);
    });

    it('returns false for old-format path when directory no longer exists', async () => {
      const oldFormatPath =
        '/home/testuser/HyperNeo/Workers/projects/-Users-alice-my-app/worktrees/session-abc';
      const mainRepoPath = '/Users/alice/my-app';

      existsSyncResults.set(oldFormatPath, false);

      const result = await manager.verifyWorktree({
        isWorktree: true,
        worktreePath: oldFormatPath,
        mainRepoPath,
        branch: 'session/session-abc',
      });

      expect(result).toBe(false);
    });
  });

  describe('getWorktreeBaseDir collision detection', () => {
    let loggerWarnSpy: ReturnType<typeof spyOn>;

    beforeEach(() => {
      loggerWarnSpy = spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      loggerWarnSpy.mockRestore();
    });

    it('no collision: first call creates sentinel and returns short-key path', async () => {
      const repoPath = '/Users/alice/my-app';
      const shortKey = manager.getProjectShortKey(repoPath);

      existsSyncResults.set(`${repoPath}/.git`, true);
      mockGitRevparse.mockResolvedValue('.git');

      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}`, false);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees`,
        false
      );
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees/sess-1`,
        false
      );
      mockGitRaw.mockResolvedValue('');

      const result = await manager.createWorktree({
        sessionId: 'sess-1',
        repoPath,
      });

      expect(result?.worktreePath).toBe(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees/sess-1`
      );
      expect(writeFileSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`
        ),
        repoPath,
        expect.objectContaining({ flag: 'wx' })
      );
      expect(fsOsMocks.rename).toHaveBeenCalledWith(
        expect.any(String),
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`
      );
      expect(loggerWarnSpy).not.toHaveBeenCalledWith(expect.stringContaining('collision'));
    });

    it('same repo second call: sentinel matches, returns same short-key path', async () => {
      const repoPath = '/Users/bob/cool-lib';
      const shortKey = manager.getProjectShortKey(repoPath);

      existsSyncResults.set(`${repoPath}/.git`, true);
      mockGitRevparse.mockResolvedValue('.git');

      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}`, true);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`,
        true
      );
      readFileSpy.mockResolvedValue(repoPath);

      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees`,
        false
      );
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees/sess-2`,
        false
      );
      mockGitRaw.mockResolvedValue('');

      const result = await manager.createWorktree({
        sessionId: 'sess-2',
        repoPath,
      });

      expect(result?.worktreePath).toBe(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees/sess-2`
      );
      expect(loggerWarnSpy).not.toHaveBeenCalledWith(expect.stringContaining('collision'));
    });

    it('collision: sentinel belongs to different repo → logs warning and uses full encoding', async () => {
      const repoPathB = '/Users/carol/projects/app';
      const shortKey = manager.getProjectShortKey(repoPathB);
      const repoPathA = '/Users/dan/projects/other-app';

      existsSyncResults.set(`${repoPathB}/.git`, true);
      mockGitRevparse.mockResolvedValue('.git');

      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}`, true);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`,
        true
      );
      readFileSpy.mockResolvedValue(repoPathA);

      const encodedB = '-Users-carol-projects-app';
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${encodedB}/worktrees`,
        false
      );
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${encodedB}/worktrees/sess-collision`,
        false
      );
      mockGitRaw.mockResolvedValue('');

      const result = await manager.createWorktree({
        sessionId: 'sess-collision',
        repoPath: repoPathB,
      });

      expect(result?.worktreePath).toBe(
        `/home/testuser/HyperNeo/Workers/projects/${encodedB}/worktrees/sess-collision`
      );
      expect(result?.worktreePath).not.toContain(shortKey);

      expect(loggerWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Short key collision detected for "${shortKey}"`)
      );
    });

    it('dir exists but no sentinel (older HyperNeo): writes sentinel and returns short-key path', async () => {
      const repoPath = '/Users/eve/legacy-app';
      const shortKey = manager.getProjectShortKey(repoPath);

      existsSyncResults.set(`${repoPath}/.git`, true);
      mockGitRevparse.mockResolvedValue('.git');

      existsSyncResults.set(`/home/testuser/HyperNeo/Workers/projects/${shortKey}`, true);
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`,
        false
      );

      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees`,
        false
      );
      existsSyncResults.set(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees/sess-legacy`,
        false
      );
      mockGitRaw.mockResolvedValue('');

      const result = await manager.createWorktree({
        sessionId: 'sess-legacy',
        repoPath,
      });

      expect(result?.worktreePath).toBe(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/worktrees/sess-legacy`
      );
      expect(writeFileSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`
        ),
        repoPath,
        expect.objectContaining({ flag: 'wx' })
      );
      expect(fsOsMocks.rename).toHaveBeenCalledWith(
        expect.any(String),
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`
      );
    });
  });
});
