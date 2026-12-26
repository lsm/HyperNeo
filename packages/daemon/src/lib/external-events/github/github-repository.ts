import {
  countGitHubSpacesWithPollingIntent,
  listGitHubPollingRepos,
  listGitHubPollingConfiguredRepos,
} from '../../../storage/repositories/github-polling-repos-read.ts';
import { upsertGitHubWatchedRepo } from '../../../storage/repositories/github-watched-upsert-persist.ts';
import { persistGitHubPollCursorJson } from '../../../storage/repositories/github-cursor-persist.ts';
import {
  findGitHubWatchedRepo,
  findGitHubWatchedRepoById,
} from '../../../storage/repositories/github-watched-repo-lookups.ts';
import { persistGitHubPollingIntent } from '../../../storage/repositories/github-polling-intent-persist.ts';
import { persistGitHubFilterCurrentUser } from '../../../storage/repositories/github-filter-persist.ts';
import { listGitHubWatchedRepos } from '../../../storage/repositories/github-watched-repos-read.ts';
import {
  readGitHubSpaceEnabled,
  readGitHubPollingIntent,
  readGitHubFilterCurrentUser,
} from '../../../storage/repositories/github-space-settings-read.ts';
import { persistGitHubSpaceEnabled } from '../../../storage/repositories/github-space-enabled-persist.ts';
import {
  gitHubWatchedTableForId,
  gitHubWatchedTableForScope,
} from '../../../storage/repositories/github-scope.ts';
import type { Database as BunDatabase } from '../../../storage/sqlite-compat.ts';
import type { GitHubPollResume } from './github-poll-slice.ts';

export interface PollCursor {
  pollResume?: GitHubPollResume;
  lastSeenAt?: number;
  pendingLastSeenAt?: number;
  etags?: Record<string, string>;
  processedPages?: Record<string, number>;
  recentPullRequestNumbers?: number[];
  recentPullRequestHeadShas?: Record<number, string>;
  recentPullRequestHeadRepos?: Record<number, string>;
  subscribedPullRequestNumbers?: number[];
  checkRunEtags?: Record<string, string>;
  checkRunLegacyPrs?: Record<string, number>;
  checkRunPollingEnabledAt?: number;
  checkRunHeadLastSeenAt?: Record<string, number>;
  checkRunHeadPendingLastSeenAt?: Record<string, number>;
  pullsSeedInProgress?: boolean;
  seenReactionIds?: Record<string, boolean>;
  reactionEtags?: Record<number, string>;
  mergeConflictStates?: Record<number, boolean>;
  mergeConflictSequences?: Record<number, number>;
  mergeConflictEtags?: Record<number, string>;
  seenReviewIds?: Record<string, boolean>;
  reviewEtags?: Record<number, string>;
  reviewLastSeenAt?: Record<number, number>;
  endpointLastSeenAt?: Record<string, number>;
  endpointPendingLastSeenAt?: Record<string, number>;
  lastPollError?: string | null;
  lastPartialPollError?: string | null;
  lastReactionPollAt?: number | null;
  lastPollCredentialFingerprint?: string;
  selfLogin?: { login: string; fingerprint: string };
}

export interface GitHubWatchedRepo {
  id: string;
  spaceId: string;
  owner: string;
  repo: string;
  enabled: boolean;
  webhookEnabled: boolean;
  pollingEnabled: boolean;
  webhookSecret: string | null;
  webhookRemoteId: number | null;
  webhookUrl: string | null;
  webhookAutoRegistered: boolean;
  webhookActive: boolean | null;
  webhookLastCheckedAt: number | null;
  webhookLastError: string | null;
  webhookConfiguredAt: number | null;
  lastWebhookAt: number | null;
  lastPollAt: number | null;
  pollCursor: PollCursor | null;
  createdAt: number;
  updatedAt: number;
}

export class GitHubEventExtensionRepository {
  constructor(private readonly db: BunDatabase) {}

  upsertWatchedRepo(params: {
    spaceId: string;
    owner: string;
    repo: string;
    enabled?: boolean;
    webhookEnabled?: boolean;
    pollingEnabled?: boolean;
    webhookSecret?: string | null;
    webhookRemoteId?: number | null;
    webhookUrl?: string | null;
    webhookAutoRegistered?: boolean;
    webhookActive?: boolean | null;
    webhookLastCheckedAt?: number | null;
    webhookLastError?: string | null;
    webhookConfiguredAt?: number | null;
  }): GitHubWatchedRepo {
    return upsertGitHubWatchedRepo(this.db, params);
  }

  setRepoEnabled(spaceId: string, enabled: boolean): number {
    const now = Date.now();
    return persistGitHubSpaceEnabled(this.db, spaceId, enabled, now);
  }

  setPollingIntent(spaceId: string, enabled: boolean): void {
    const now = Date.now();
    persistGitHubPollingIntent(this.db, spaceId, enabled, now);
  }

  getPollingIntent(spaceId: string): boolean {
    return readGitHubPollingIntent(this.db, spaceId);
  }

  setFilterCurrentUser(spaceId: string, enabled: boolean): void {
    const now = Date.now();
    persistGitHubFilterCurrentUser(this.db, spaceId, enabled, now);
  }

  getFilterCurrentUser(spaceId: string): boolean {
    return readGitHubFilterCurrentUser(this.db, spaceId);
  }

  countSpacesWithPollingIntent(): number {
    return countGitHubSpacesWithPollingIntent(this.db);
  }

  removeWatchedRepo(spaceId: string, owner: string, repo: string): boolean {
    const table = gitHubWatchedTableForScope(this.db, spaceId);
    if (!table) return false;
    return (
      this.db
        .prepare(
          `DELETE FROM ${table} WHERE space_id = ? AND lower(owner)=lower(?) AND lower(repo)=lower(?)`
        )
        .run(spaceId, owner, repo).changes > 0
    );
  }

  isScopeEnabled(spaceId: string): boolean {
    return readGitHubSpaceEnabled(this.db, spaceId);
  }

  listWatchedRepos(spaceId?: string): GitHubWatchedRepo[] {
    return listGitHubWatchedRepos(this.db, spaceId);
  }

  listPollingRepos(spaceId?: string): GitHubWatchedRepo[] {
    return listGitHubPollingRepos(this.db, spaceId);
  }

  listAllPollingConfiguredRepos(spaceId?: string): GitHubWatchedRepo[] {
    return listGitHubPollingConfiguredRepos(this.db, spaceId);
  }

  getWatchedRepo(spaceId: string, owner: string, repo: string): GitHubWatchedRepo | null {
    return findGitHubWatchedRepo(this.db, spaceId, owner, repo);
  }

  getWatchedRepoById(id: string): GitHubWatchedRepo | null {
    return findGitHubWatchedRepoById(this.db, id);
  }

  updatePollCursor(id: string, cursor: PollCursor): void {
    const table = gitHubWatchedTableForId(this.db, id);
    if (!table) return;
    this.db
      .prepare(`UPDATE ${table} SET last_poll_at = ?, poll_cursor = ?, updated_at = ? WHERE id = ?`)
      .run(Date.now(), JSON.stringify(cursor), Date.now(), id);
  }

  updatePollCursorJson(id: string, cursor: PollCursor): void {
    persistGitHubPollCursorJson(this.db, id, cursor);
  }

  clearPollErrorsForAllRepos(): void {
    for (const repo of this.listWatchedRepos()) {
      if (!repo.pollCursor?.lastPollError && !repo.pollCursor?.lastPartialPollError) continue;
      this.updatePollCursorJson(repo.id, {
        ...repo.pollCursor,
        lastPollError: null,
        lastPartialPollError: null,
      });
    }
  }

  recordPollFailure(id: string, error: string, accessible = false): void {
    const existing = this.getWatchedRepoById(id);
    if (!existing) return;
    this.updatePollCursorJson(id, {
      ...existing.pollCursor,
      ...(accessible
        ? {
            lastPartialPollError: error,
            lastPollError: null,
          }
        : {
            lastPollError: error,
            lastPartialPollError: null,
          }),
    });
  }
}
