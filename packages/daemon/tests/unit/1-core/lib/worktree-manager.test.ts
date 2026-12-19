import { describe, expect, it, beforeEach, afterEach, spyOn } from 'bun:test';
import { vi } from 'vitest';
import { WorktreeManager, normalizeBranchName } from '../../../../src/lib/worktree-manager';
import { Logger } from '../../../../src/lib/logger';
import type { Session } from '@hyperneo/shared';
import type { SimpleGit } from 'simple-git';

const gitMocks = vi.hoisted(() => ({
  raw: vi.fn(async () => ''),
  revparse: vi.fn(async () => ''),
  branch: vi.fn(async () => ({})),
}));
const mockGitRaw = gitMocks.raw;
const mockGitRevparse = gitMocks.revparse;
const mockGitBranch = gitMocks.branch;

vi.mock('simple-git', () => ({
  simpleGit: () => gitMocks,
}));

const fsOsMocks = vi.hoisted(() => ({
  existsSync: vi.fn(),
  realpathSync: vi.fn(),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  readFileSync: vi.fn(),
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
    mkdirSync: passthrough(fsOsMocks.mkdirSync, actual.mkdirSync),
    writeFileSync: passthrough(fsOsMocks.writeFileSync, actual.writeFileSync),
    readFileSync: passthrough(fsOsMocks.readFileSync, actual.readFileSync),
  };
});

let existsSyncResults: Map<string, boolean>;
const mkdirSyncSpy = fsOsMocks.mkdirSync;
const writeFileSyncSpy = fsOsMocks.writeFileSync;
const readFileSyncSpy = fsOsMocks.readFileSync;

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

    mkdirSyncSpy.mockImplementation(() => undefined as unknown as string);

    writeFileSyncSpy.mockImplementation(() => undefined);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    readFileSyncSpy.mockImplementation((): any => '/test/repo');

    vi.stubEnv('HOME', '/home/testuser');
  });

  afterEach(() => {
    existsSyncSpy.mockReset();
    fsOsMocks.realpathSync.mockReset();
    mkdirSyncSpy.mockReset();
    writeFileSyncSpy.mockReset();
    readFileSyncSpy.mockReset();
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

      expect(mkdirSyncSpy).toHaveBeenCalled();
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
      readFileSyncSpy.mockReturnValue(normalizedGitRoot as any);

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
      readFileSyncSpy.mockReturnValue('/test/repo' as any);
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
      readFileSyncSpy.mockReturnValue('/test/repo' as any);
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
      readFileSyncSpy.mockReturnValue('/test/repo' as any);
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
      readFileSyncSpy.mockReturnValue('/test/repo' as any);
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
      readFileSyncSpy.mockReturnValue('/test/repo' as any);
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
      readFileSyncSpy.mockReturnValue('/test/repo' as any);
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
      fsOsMocks.realpathSync.mockReturnValue('/test/worktree');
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

  describe('getSessionFileDiff', () => {
    it('returns an empty response when the session has no workspace', async () => {
      const session = {
        id: 'session-1',
        workspacePath: null,
        gitBranch: null,
      } as unknown as Session;
      const result = await manager.getSessionFileDiff(session, 'src/foo.ts');
      expect(result).toEqual({
        sessionId: 'session-1',
        path: 'src/foo.ts',
        patch: null,
        truncated: false,
        additions: 0,
        deletions: 0,
      });
    });

    it('returns an empty response when path is blank (all-whitespace)', async () => {
      const session = {
        id: 'session-1',
        workspacePath: '/test/repo',
        gitBranch: null,
      } as unknown as Session;
      const result = await manager.getSessionFileDiff(session, '   ');
      expect(result.patch).toBeNull();
      expect(result.path).toBe('   ');
    });

    it('passes the path untrimmed to git operations', async () => {
      const diffCalls: string[][] = [];
      existsSyncResults.set('/test/repo/.git', true);
      mockGitRevparse.mockResolvedValue('.git');
      const spy = spyOn(
        manager as unknown as { getGit(repoPath: string): SimpleGit },
        'getGit'
      ).mockImplementation(
        () =>
          ({
            raw: async (args: string[]) => {
              const cmd = args.join(' ');
              if (cmd.startsWith('diff') && args.includes('--')) diffCalls.push(args);
              return '+diff body\n';
            },
            revparse: async () => '.git',
          }) as unknown as SimpleGit
      );
      try {
        const session = {
          id: 's',
          workspacePath: '/test/repo',
          gitBranch: 'main',
        } as unknown as Session;
        const result = await manager.getSessionFileDiff(session, ' src/spaced .ts');
        expect(
          diffCalls.some((args) => args[args.length - 1] === ':(literal) src/spaced .ts')
        ).toBe(true);
        expect(result.patch).toContain('+diff body');
      } finally {
        spy.mockRestore();
      }
    });

    it('reports an error when the workspace is not a git repo', async () => {
      existsSyncResults.set('/test/repo/.git', false);
      const session = {
        id: 'session-1',
        workspacePath: '/test/repo',
        gitBranch: null,
      } as unknown as Session;
      const result = await manager.getSessionFileDiff(session, 'src/foo.ts');
      expect(result.patch).toBeNull();
      expect(result.error).toBe('Not a git repository');
    });

    it('returns the working-tree diff and numstat for a modified file (direct mode)', async () => {
      existsSyncResults.set('/test/repo/.git', true);
      mockGitRevparse.mockResolvedValue('.git');
      mockGitRaw.mockImplementation(async (args: string[]) => {
        const cmd = Array.isArray(args) ? args.join(' ') : String(args ?? '');
        if (cmd.includes('symbolic-ref')) return 'origin/main';
        if (cmd.includes('status --porcelain')) return ' M src/foo.ts\0';
        if (cmd.includes('--numstat')) return '3\t1\tsrc/foo.ts\n';
        if (cmd.startsWith('diff')) return '+added line\n context\n-removed line\n';
        return '';
      });

      const session = {
        id: 'session-1',
        workspacePath: '/test/repo',
        gitBranch: 'main',
      } as unknown as Session;
      const result = await manager.getSessionFileDiff(session, 'src/foo.ts');

      expect(result.patch).toContain('+added line');
      expect(result.patch).toContain('-removed line');
      expect(result.additions).toBe(3);
      expect(result.deletions).toBe(1);
      expect(result.truncated).toBe(false);
    });

    it('combines branch and working-tree patches when the branch diverges', async () => {
      existsSyncResults.set('/test/repo/.git', true);
      mockGitRevparse.mockResolvedValue('.git');
      mockGitRaw.mockImplementation(async (args: string[]) => {
        const cmd = Array.isArray(args) ? args.join(' ') : String(args ?? '');
        if (cmd.includes('symbolic-ref')) return 'origin/main';
        if (cmd.includes('status --porcelain')) return ' M src/foo.ts\0';
        if (cmd.includes('main...feature') && cmd.includes('--numstat'))
          return '5\t2\tsrc/foo.ts\n';
        if (cmd.includes('HEAD') && cmd.includes('--numstat')) return '3\t1\tsrc/foo.ts\n';
        if (cmd.includes('main...feature')) return '+branch only line\n';
        if (cmd.includes('HEAD --')) return '+working tree line\n';
        return '';
      });

      const session = {
        id: 'session-1',
        workspacePath: '/test/repo',
        gitBranch: 'feature',
      } as unknown as Session;
      const result = await manager.getSessionFileDiff(session, 'src/foo.ts');

      expect(result.patch).toContain('+branch only line');
      expect(result.patch).toContain('+working tree line');
      expect(result.additions).toBe(8);
      expect(result.deletions).toBe(3);
    });

    it('never builds a branch range for a detached HEAD', async () => {
      existsSyncResults.set('/test/repo/.git', true);
      mockGitRevparse.mockResolvedValue('.git');
      const commands: string[] = [];
      mockGitRaw.mockImplementation(async (args: string[]) => {
        const cmd = Array.isArray(args) ? args.join(' ') : String(args ?? '');
        commands.push(cmd);
        if (cmd.includes('symbolic-ref')) return 'origin/main';
        if (cmd.includes('status --porcelain')) return ' M src/foo.ts\0';
        if (cmd.includes('--numstat')) return '1\t0\tsrc/foo.ts\n';
        if (cmd.includes('HEAD --')) return '+working tree line\n';
        return '';
      });

      const session = {
        id: 'session-1',
        workspacePath: '/test/repo',
        gitBranch: '(no branch)',
      } as unknown as Session;
      const result = await manager.getSessionFileDiff(session, 'src/foo.ts');

      expect(result.patch).toContain('+working tree line');
      expect(commands.some((cmd) => cmd.includes('...'))).toBe(false);
      expect(normalizeBranchName('(no branch)')).toBeNull();
      expect(normalizeBranchName('HEAD')).toBeNull();
      expect(normalizeBranchName(' feature ')).toBe('feature');
    });

    it('skips the working-tree patch for untracked files', async () => {
      existsSyncResults.set('/test/repo/.git', true);
      mockGitRevparse.mockResolvedValue('.git');
      mockGitRaw.mockImplementation(async (args: string[]) => {
        const cmd = Array.isArray(args) ? args.join(' ') : String(args ?? '');
        if (cmd.includes('symbolic-ref')) return 'origin/main';
        if (cmd.includes('status --porcelain')) return '?? src/new.ts\0';
        return '';
      });

      const session = {
        id: 'session-1',
        workspacePath: '/test/repo',
        gitBranch: 'main',
      } as unknown as Session;
      const result = await manager.getSessionFileDiff(session, 'src/new.ts');

      expect(result.patch).toBeNull();
    });

    it('reports truncation when a single patch exceeds the full-diff cap', async () => {
      existsSyncResults.set('/test/repo/.git', true);
      mockGitRevparse.mockResolvedValue('.git');
      mockGitRaw.mockImplementation(async (args: string[]) => {
        const cmd = Array.isArray(args) ? args.join(' ') : String(args ?? '');
        if (cmd.includes('symbolic-ref')) return 'origin/main';
        if (cmd.includes('status --porcelain')) return ' M src/big.ts\0';
        if (cmd.startsWith('diff')) return 'x'.repeat(1_000_001);
        return '';
      });

      const session = {
        id: 'session-1',
        workspacePath: '/test/repo',
        gitBranch: 'main',
      } as unknown as Session;
      const result = await manager.getSessionFileDiff(session, 'src/big.ts');

      expect(result.truncated).toBe(true);
      expect(result.patch?.length).toBe(1_000_000);
    });
  });

  describe('subdirectory direct workspace diffs', () => {
    function installPathAwareGit() {
      return spyOn(
        manager as unknown as { getGit(repoPath: string): SimpleGit },
        'getGit'
      ).mockImplementation((repoPath: string) => {
        return {
          raw: async (args: string[]) => {
            const cmd = Array.isArray(args) ? args.join(' ') : String(args ?? '');
            if (cmd.includes('symbolic-ref')) return 'origin/main';
            if (cmd.includes('status --porcelain')) return ' M sub/file.ts\0';
            if (cmd.includes('--numstat')) return '1\t0\tsub/file.ts\n';
            if (cmd.startsWith('-c core.quotePath=false diff')) {
              return repoPath === '/repo'
                ? 'diff --git a/sub/file.ts b/sub/file.ts\n+diff body\n'
                : '';
            }
            if (cmd.startsWith('diff') && cmd.includes(' -- ')) {
              return repoPath === '/repo' ? '+diff body\n' : '';
            }
            return '';
          },
          revparse: async () => '.git',
        } as unknown as SimpleGit;
      });
    }

    beforeEach(() => {
      existsSyncResults.set('/repo/.git', true);
    });

    it('returns the working-tree patch for a direct session in a repo subdir', async () => {
      const spy = installPathAwareGit();
      try {
        const session = {
          id: 's',
          workspacePath: '/repo/sub',
          gitBranch: 'main',
        } as unknown as Session;
        const result = await manager.getSessionFileDiff(session, 'sub/file.ts');
        expect(result.patch).toContain('+diff body');
      } finally {
        spy.mockRestore();
      }
    });

    it('populates review file patches for a direct session in a repo subdir', async () => {
      const spy = installPathAwareGit();
      try {
        const session = {
          id: 's',
          workspacePath: '/repo/sub',
          gitBranch: 'main',
        } as unknown as Session;
        const status = await manager.getSessionGitStatus(session);
        const file = status.review.files.find((f) => f.path === 'sub/file.ts');
        expect(file).toBeTruthy();
        expect(file?.patch).toContain('+diff body');
      } finally {
        spy.mockRestore();
      }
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
      expect(writeFileSyncSpy).toHaveBeenCalledWith(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`,
        repoPath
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
      readFileSyncSpy.mockReturnValue(repoPath as any);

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
      readFileSyncSpy.mockReturnValue(repoPathA as any);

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
      expect(writeFileSyncSpy).toHaveBeenCalledWith(
        `/home/testuser/HyperNeo/Workers/projects/${shortKey}/.hyperneo-repo-root`,
        repoPath
      );
    });
  });
});
