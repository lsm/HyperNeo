import { mkdir, realpath } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import type {
  WorktreeMetadata,
  CommitInfo,
  WorktreeCommitStatus,
  GitBranchesResponse,
} from '@hyperneo/shared';
import { Logger } from './logger.ts';
import { gitReader, type GitReader, requireRepositoryFolder } from './read-git.ts';
import { exclusiveWorkerRoot } from './drivers/exclusive-worker-workspace.ts';
import { getProjectShortKey, getWorktreeBaseDir } from './worktree-path-utils.ts';
import { fileExists } from './drivers/file-presence.ts';

export interface WorktreeInfo {
  path: string;
  branch: string;
  commit: string;
  isPrunable: boolean;
}

export interface CreateWorktreeOptions {
  sessionId: string;
  repoPath: string;
  branchName?: string;
  baseBranch?: string;
  exclusiveWorkspace?: true;
}

export function normalizeBranchName(value: string | null | undefined): string | null {
  const name = value?.trim() ?? '';
  if (!name || name === 'HEAD' || name.startsWith('(') || /\s/.test(name)) return null;
  return name;
}

function parseLocalBranches(output: string): { all: string[]; current: string | undefined } {
  const all: string[] = [];
  let current: string | undefined;
  for (const line of output.split('\n').filter(Boolean)) {
    const label = line.slice(1);
    const name = label.startsWith('(')
      ? /^\((?:HEAD )?detached (?:from|at) (\S+)\)$/.exec(label)?.[1]
      : label;
    if (!name) continue;
    all.push(name);
    if (line.startsWith('*')) current = name;
  }
  return { all, current };
}

export class WorktreeManager {
  private logger = new Logger('WorktreeManager');

  private getGit(repoPath: string): GitReader {
    return gitReader(repoPath, { timeoutMs: null });
  }

  async findGitRoot(path: string): Promise<string | null> {
    try {
      let currentPath = normalize(path);
      const root = dirname(currentPath);

      while (currentPath !== root) {
        if (await fileExists(join(currentPath, '.git'))) {
          const git = this.getGit(currentPath);
          await git.raw(['rev-parse', '--git-dir']);
          return currentPath;
        }
        currentPath = dirname(currentPath);
      }

      if (await fileExists(join(root, '.git'))) {
        const git = this.getGit(root);
        await git.raw(['rev-parse', '--git-dir']);
        return root;
      }

      this.logger.warn(`No .git found traversing from: ${path}`);
      return null;
    } catch (error) {
      this.logger.warn(`findGitRoot failed for ${path}:`, error);
      return null;
    }
  }

  async detectGitSupport(workspacePath: string): Promise<{
    isGitRepo: boolean;
    gitRoot: string | null;
  }> {
    const gitRoot = await this.findGitRoot(workspacePath);
    return {
      isGitRepo: gitRoot !== null,
      gitRoot,
    };
  }

  async getRepoGitInfo(workspacePath: string): Promise<GitBranchesResponse> {
    const empty: GitBranchesResponse = {
      isGitRepo: false,
      gitRoot: null,
      currentBranch: null,
      defaultBranch: null,
      branches: [],
      isDirty: false,
    };

    const trimmed = workspacePath?.trim();
    if (!trimmed) return empty;

    const gitRoot = await this.findGitRoot(trimmed);
    if (!gitRoot) return empty;

    const git = this.getGit(gitRoot);

    let branches: string[] = [];
    let currentBranch: string | null = null;
    try {
      const listed = parseLocalBranches(
        await git.raw(['branch', '--list', '--format=%(HEAD)%(refname:lstrip=2)'])
      );
      branches = listed.all;
      currentBranch = normalizeBranchName(listed.current);
    } catch (error) {
      this.logger.warn(`getRepoGitInfo: failed to list branches for ${gitRoot}:`, error);
    }

    let defaultBranch: string | null = null;
    try {
      const detected = await this.getDefaultBranch(gitRoot);
      defaultBranch = detected && detected !== 'HEAD' ? detected : null;
    } catch (error) {
      this.logger.warn(`getRepoGitInfo: failed to resolve default branch for ${gitRoot}:`, error);
    }

    let isDirty = false;
    try {
      isDirty = (await git.raw(['status', '--porcelain', '-unormal'])) !== '';
    } catch (error) {
      this.logger.warn(`getRepoGitInfo: failed to read status for ${gitRoot}:`, error);
    }

    return { isGitRepo: true, gitRoot, currentBranch, defaultBranch, branches, isDirty };
  }

  private async checkBranchExists(repoPath: string, branchName: string): Promise<boolean> {
    try {
      const git = this.getGit(repoPath);
      const result = await git.raw(['branch', '--list', branchName]);
      return result.trim().length > 0;
    } catch {
      return false;
    }
  }

  async resolveUnarchiveBase(repoPath: string, recordedBranch: string) {
    for (const branch of [recordedBranch, 'dev']) {
      if (await this.checkBranchExists(repoPath, branch)) {
        return { branch, ref: `refs/heads/${branch}` };
      }
    }

    const defaultBranch = await this.getDefaultBranch(repoPath);
    if (defaultBranch !== 'HEAD') {
      if (await this.checkBranchExists(repoPath, defaultBranch)) {
        return { branch: defaultBranch, ref: `refs/heads/${defaultBranch}` };
      }
      const branch = `origin/${defaultBranch}`;
      const ref = `refs/remotes/${branch}`;
      try {
        await this.getGit(repoPath).raw(['rev-parse', '--verify', ref]);
        return { branch, ref };
      } catch {}
    }

    return { branch: (await this.getCurrentBranch(repoPath)) ?? 'HEAD', ref: 'HEAD' };
  }

  public getProjectShortKey(repoPath: string): string {
    return getProjectShortKey(repoPath);
  }

  private getWorktreeBaseDir(gitRoot: string): Promise<string> {
    return getWorktreeBaseDir(gitRoot, (msg) => this.logger.warn(msg));
  }

  async createWorktree(options: CreateWorktreeOptions): Promise<WorktreeMetadata | null> {
    const { sessionId, repoPath, branchName: customBranchName, baseBranch = 'HEAD' } = options;

    const gitRoot = await this.findGitRoot(repoPath);
    if (!gitRoot) {
      this.logger.warn(`createWorktree: no git root found for repoPath=${repoPath}`);
      return null;
    }

    const git = this.getGit(gitRoot);

    const worktreesDir = options.exclusiveWorkspace
      ? exclusiveWorkerRoot()
      : await this.getWorktreeBaseDir(gitRoot);
    if (!(await fileExists(worktreesDir))) {
      await mkdir(worktreesDir, { recursive: true });
    }

    const safeSessionId = sessionId.replace(/:/g, '-');
    const worktreePath = join(worktreesDir, safeSessionId);
    let branchName = customBranchName || `session/${safeSessionId}`;

    if (await fileExists(worktreePath)) {
      throw new Error(
        `Failed to create worktree: Worktree directory already exists: ${worktreePath}`
      );
    }

    try {
      const branchExists =
        !options.exclusiveWorkspace && (await this.checkBranchExists(gitRoot, branchName));
      if (branchExists) {
        this.logger.warn(`Stale branch detected: ${branchName} — deleting and recreating`);
        try {
          await git.raw(['branch', '-D', branchName]);
        } catch {
          this.logger.warn(
            `Could not delete branch ${branchName} (may be checked out in another worktree) — falling back to session/${safeSessionId}`
          );
          branchName = `session/${safeSessionId}`;
        }
      }

      await git.raw(['worktree', 'add', worktreePath, '-b', branchName, baseBranch]);

      try {
        const worktreeGit = this.getGit(worktreePath);
        await worktreeGit.raw(['submodule', 'update', '--init', '--recursive']);
        /* v8 ignore next 2 */
      } catch {}

      return {
        isWorktree: true,
        worktreePath,
        mainRepoPath: gitRoot,
        branch: branchName,
      };
    } catch (error) {
      this.logger.error(' Failed to create worktree:', error);

      if (existsSync(worktreePath)) {
        try {
          await git.raw(['worktree', 'remove', worktreePath, '--force']);
          this.logger.info('Removed worker worktree', {
            directory: worktreePath,
            reason: 'worktree creation rollback',
          });
        } catch (cleanupError) {
          this.logger.error(' Failed to clean up worktree:', cleanupError);
        }
      }

      throw new Error(
        `Failed to create worktree: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  async removeWorktree(
    worktree: WorktreeMetadata,
    deleteBranch = true,
    reason = 'requested removal'
  ): Promise<void> {
    const { worktreePath, mainRepoPath, branch } = worktree;

    const git = this.getGit(mainRepoPath);

    try {
      await requireRepositoryFolder(mainRepoPath);
      const worktrees = await this.listWorktrees(mainRepoPath);
      const canonicalPath = existsSync(worktreePath) ? realpathSync(worktreePath) : worktreePath;

      if (worktrees.some((w) => w.path === canonicalPath)) {
        await git.raw(['worktree', 'remove', canonicalPath, '--force']);
        this.logger.info('Removed worker worktree', { directory: canonicalPath, reason });
      }

      if (deleteBranch && branch) {
        try {
          await git.raw(['branch', '-D', branch]);
        } catch {}
      }
    } catch (error) {
      this.logger.error(' Failed to remove worktree:', error);
      throw new Error(
        `Failed to remove worktree: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  async listWorktrees(repoPath: string): Promise<WorktreeInfo[]> {
    const gitRoot = await this.findGitRoot(repoPath);
    if (!gitRoot) {
      return [];
    }

    const git = this.getGit(gitRoot);

    try {
      const output = await git.raw(['worktree', 'list', '--porcelain']);
      return this.parseWorktreeList(output);
    } catch (error) {
      this.logger.error(' Failed to list worktrees:', error);
      return [];
    }
  }

  private parseWorktreeList(output: string): WorktreeInfo[] {
    const worktrees: WorktreeInfo[] = [];
    const lines = output.trim().split('\n');

    let currentWorktree: Partial<WorktreeInfo> = {};

    for (const line of lines) {
      if (line.startsWith('worktree ')) {
        if (currentWorktree.path) {
          worktrees.push(currentWorktree as WorktreeInfo);
        }
        currentWorktree = {
          path: line.substring('worktree '.length),
          branch: '',
          commit: '',
          isPrunable: false,
        };
      } else if (line.startsWith('HEAD ')) {
        currentWorktree.commit = line.substring('HEAD '.length);
      } else if (line.startsWith('branch ')) {
        currentWorktree.branch = line.substring('branch '.length).replace('refs/heads/', '');
      } else if (line === 'prunable') {
        currentWorktree.isPrunable = true;
      } else if (line === '') {
        if (currentWorktree.path) {
          worktrees.push(currentWorktree as WorktreeInfo);
          currentWorktree = {};
        }
      }
    }

    if (currentWorktree.path) {
      worktrees.push(currentWorktree as WorktreeInfo);
    }

    return worktrees;
  }

  async verifyWorktree(worktree: WorktreeMetadata): Promise<boolean> {
    const { worktreePath, mainRepoPath } = worktree;

    if (!(await fileExists(worktreePath))) {
      return false;
    }

    const canonicalPath = await realpath(worktreePath);
    const worktrees = await this.listWorktrees(mainRepoPath);
    return worktrees.some((w) => w.path === canonicalPath);
  }

  async getCurrentBranch(worktreePath: string): Promise<string | null> {
    const git = this.getGit(worktreePath);

    try {
      return normalizeBranchName(await git.raw(['branch', '--show-current']));
    } catch {
      try {
        return normalizeBranchName(await git.raw(['rev-parse', '--abbrev-ref', 'HEAD']));
      } catch {
        return null;
      }
    }
  }

  async renameBranch(repoPath: string, oldBranch: string, newBranch: string): Promise<boolean> {
    try {
      const git = this.getGit(repoPath);

      const branchExists = await this.checkBranchExists(repoPath, newBranch);
      if (branchExists) {
        return false;
      }

      await git.raw(['branch', '-m', oldBranch, newBranch]);
      return true;
    } catch (error) {
      this.logger.error('Failed to rename branch:', error);
      return false;
    }
  }

  private async getDefaultBranch(repoPath: string): Promise<string> {
    const git = this.getGit(repoPath);

    try {
      const defaultBranch = await git.raw(['symbolic-ref', 'refs/remotes/origin/HEAD', '--short']);
      const branchName = defaultBranch.trim().replace('origin/', '');
      if (branchName) {
        return branchName;
      }
    } catch {}

    try {
      await git.raw(['rev-parse', '--verify', 'main']);
      return 'main';
    } catch {
      try {
        await git.raw(['rev-parse', '--verify', 'master']);
        return 'master';
      } catch {
        return 'HEAD';
      }
    }
  }

  private async detectCurrentBranch(repoPath: string): Promise<string> {
    const git = this.getGit(repoPath);

    try {
      const currentBranch = (await git.raw(['branch', '--show-current'])).trim();
      if (currentBranch) {
        return currentBranch;
      }
    } catch {}

    return await this.getDefaultBranch(repoPath);
  }

  private async getBaseBranch(repoPath: string): Promise<string> {
    const git = this.getGit(repoPath);
    const currentBranch = await this.detectCurrentBranch(repoPath);

    if (currentBranch.startsWith('session/')) {
      const devBranches = ['dev', 'develop', 'development', 'main', 'master'];
      for (const branch of devBranches) {
        try {
          await git.raw(['rev-parse', '--verify', branch]);
          return branch;
        } catch {}
      }
    }

    if (['dev', 'develop', 'development'].includes(currentBranch)) {
      return currentBranch;
    }

    for (const preferredBranch of ['main', 'master']) {
      try {
        await git.raw(['rev-parse', '--verify', preferredBranch]);
        return preferredBranch;
      } catch {}
    }

    return currentBranch;
  }

  private async isCommitAncestor(
    repoPath: string,
    commitHash: string,
    branch: string
  ): Promise<boolean> {
    try {
      const git = this.getGit(repoPath);
      const mergeBase = (await git.raw(['merge-base', branch, commitHash])).trim();

      return mergeBase === commitHash || mergeBase.startsWith(commitHash);
    } catch {
      return false;
    }
  }

  private async commitsOnlyOnBranch(
    repoPath: string,
    branch: string,
    alsoDeleting: readonly string[]
  ): Promise<Set<string> | null> {
    const git = this.getGit(repoPath);
    const removed = new Set([branch, ...alsoDeleting].map((name) => `refs/heads/${name}`));
    try {
      const refs = (
        await git.raw(['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'])
      )
        .split('\n')
        .map((ref) => ref.trim())
        .filter((ref) => ref && !removed.has(ref));
      const output = await git.raw(['rev-list', branch, '--not', ...refs]);
      return new Set(
        output
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
      );
    } catch {
      return null;
    }
  }

  async getCommitsAhead(
    worktree: WorktreeMetadata,
    baseBranch?: string,
    options: { alsoDeleting?: readonly string[] } = {}
  ): Promise<WorktreeCommitStatus> {
    const { mainRepoPath, branch } = worktree;

    try {
      await requireRepositoryFolder(mainRepoPath);
      const git = this.getGit(mainRepoPath);

      try {
        await git.raw(['rev-parse', '--verify', branch]);
      } catch {
        const defaultBranch = await this.getDefaultBranch(mainRepoPath);
        return {
          hasCommitsAhead: false,
          commits: [],
          baseBranch: baseBranch || defaultBranch,
        };
      }

      let base = baseBranch;
      if (!base) {
        base = await this.getBaseBranch(mainRepoPath);
      }

      try {
        await git.raw(['rev-parse', '--verify', base]);
      } catch {
        return {
          hasCommitsAhead: false,
          commits: [],
          baseBranch: base,
        };
      }

      const mergeBase = (await git.raw(['merge-base', base, branch])).trim();

      const sessionChangedFiles = await git.raw(['diff', '--name-only', mergeBase, branch]);
      const changedFiles = sessionChangedFiles.trim().split('\n').filter(Boolean);

      if (changedFiles.length === 0) {
        return {
          hasCommitsAhead: false,
          commits: [],
          baseBranch: base,
        };
      }

      let hasUniqueChanges = false;
      for (const file of changedFiles) {
        try {
          const diff = await git.raw(['diff', `${branch}:${file}`, `${base}:${file}`]);
          if (diff.trim()) {
            hasUniqueChanges = true;
            break;
          }
        } catch {
          hasUniqueChanges = true;
          break;
        }
      }

      if (!hasUniqueChanges) {
        return {
          hasCommitsAhead: false,
          commits: [],
          baseBranch: base,
        };
      }

      const logFormat = '--format=%H|%an|%ai|%s';
      const logOutput = await git.raw(['log', `${base}..${branch}`, logFormat]);

      const commits: Array<{ fullHash: string; info: CommitInfo }> = [];
      if (logOutput.trim()) {
        for (const line of logOutput.trim().split('\n')) {
          const [fullHash, author, date, ...messageParts] = line.split('|');
          commits.push({
            fullHash,
            info: {
              hash: fullHash.substring(0, 7),
              author,
              date,
              message: messageParts.join('|'),
            },
          });
        }
      }

      const unmergedCommits: CommitInfo[] = [];
      const uniqueToBranch = await this.commitsOnlyOnBranch(
        mainRepoPath,
        branch,
        options.alsoDeleting ?? []
      );

      for (const commit of commits) {
        if (uniqueToBranch && !uniqueToBranch.has(commit.fullHash)) continue;
        const isAncestor = await this.isCommitAncestor(mainRepoPath, commit.fullHash, base);

        if (!isAncestor) {
          unmergedCommits.push(commit.info);
        }
      }

      return {
        hasCommitsAhead: unmergedCommits.length > 0,
        commits: unmergedCommits,
        baseBranch: base,
      };
    } catch (error) {
      throw new Error(
        `Failed to check commits: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}
