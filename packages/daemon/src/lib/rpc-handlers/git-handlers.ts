import type { MessageHub } from '@hyperneo/shared';
import type { WorktreeManager } from '../worktree-manager.ts';

export function setupGitHandlers(messageHub: MessageHub, worktreeManager: WorktreeManager): void {
  messageHub.onRequest('git.branches', async (data) => {
    const { path } = (data ?? {}) as { path?: unknown };
    if (typeof path !== 'string' || path.trim().length === 0) {
      throw new Error('git.branches: "path" is required');
    }
    return worktreeManager.getRepoGitInfo(path.trim());
  });
}
