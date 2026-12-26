import type {
  GitHubEventExtension,
  GitHubTokenStatus,
} from '../../../daemon/src/lib/external-events/github/github-event-extension.ts';

const HEALTH_RECENT_ERROR_WINDOW_MS = 24 * 60 * 60 * 1000;
const REACTION_STALE_INTERVALS = 3;
const REACTION_STALE_MIN_MS = 5 * 60 * 1000;

export type GitHubHealthEventTypeKey =
  'status' | 'review_thread' | 'deployment' | 'check_suite' | 'merge_group' | 'branch_protection';

const GITHUB_HEALTH_EVENT_TYPES: ReadonlyArray<{ key: GitHubHealthEventTypeKey; label: string }> = [
  { key: 'status', label: 'Commit status' },
  { key: 'review_thread', label: 'Review threads' },
  { key: 'deployment', label: 'Deployments' },
  { key: 'check_suite', label: 'Check suites' },
  { key: 'merge_group', label: 'Merge queue' },
  { key: 'branch_protection', label: 'Branch protection' },
];

const TOPIC_SUFFIX_TO_HEALTH_TYPE: Record<string, GitHubHealthEventTypeKey> = {
  status_pending: 'status',
  status_success: 'status',
  status_failure: 'status',
  status_error: 'status',
  thread_resolved: 'review_thread',
  thread_unresolved: 'review_thread',
  deployment_created: 'deployment',
  deployment_status_success: 'deployment',
  deployment_status_failure: 'deployment',
  deployment_status_error: 'deployment',
  deployment_status_in_progress: 'deployment',
  deployment_status_queued: 'deployment',
  deployment_status_pending: 'deployment',
  suite_failed: 'check_suite',
  suite_cancelled: 'check_suite',
  merge_group_checks_requested: 'merge_group',
  merge_group_destroyed: 'merge_group',
  enqueued: 'merge_group',
  dequeued: 'merge_group',
  branch_protection_created: 'branch_protection',
  branch_protection_edited: 'branch_protection',
  branch_protection_deleted: 'branch_protection',
};

export interface GitHubHealthRepoSummary {
  owner: string;
  repo: string;
  enabled: boolean;
  webhookEnabled: boolean;
  webhookActive: boolean | null;
  webhookAutoRegistered: boolean;
  pollingEnabled: boolean;
  lastWebhookAt: number | null;
  webhookLastCheckedAt: number | null;
  lastPollAt: number | null;
  webhookLastError: string | null;
  lastPollError: string | null;
  lastPartialPollError: string | null;
  reactionTrackedPullRequests: number;
}

export interface GitHubHealthSnapshot {
  source: 'github';
  spaceId: string;
  timestamp: number;
  token: GitHubTokenStatus;
  polling: {
    globallyEnabled: boolean;
    intervalMs: number;
    active: boolean;
    pollingRepoCount: number;
    inaccessibleRepoCount: number;
    partialErrorRepoCount: number;
    neverPolledRepoCount: number;
    stalePollingRepoCount: number;
    lastPollAt: number | null;
  };
  rateLimit: {
    limited: boolean;
    until: number;
    fromRetryAfter: boolean;
    remaining: number | null;
    resetAt: number | null;
    observedAt: number;
  };
  webhook: {
    total: number;
    configured: number;
    active: number;
    inactive: number;
    unknown: number;
    deliveryEnabled: boolean;
    lastWebhookAt: number | null;
    lastCheckedAt: number | null;
    errors: Array<{ owner: string; repo: string; error: string; at: number | null }>;
  };
  reactions: {
    trackedPullRequests: number;
    lastActivityAt: number | null;
    staleRepoCount: number;
  };
  recentErrors: Array<{
    eventId: string;
    deliveryKey: string;
    topic: string;
    agentName: string | null;
    failureReason: string | null;
    updatedAt: number;
    occurredAt: number;
  }>;
  recentErrorTotal: number;
  eventTypes: Array<{
    type: GitHubHealthEventTypeKey;
    label: string;
    count: number;
    lastAt: number | null;
  }>;
  repositories: GitHubHealthRepoSummary[];
}

export async function buildGitHubHealthSnapshot(
  github: GitHubEventExtension,
  spaceId: string,
  options: { lightweight?: boolean } = {}
): Promise<GitHubHealthSnapshot> {
  const state = await github.readHealthState(options);
  const { now, token, globallyEnabled, intervalMs } = state;
  const currentCredentialFingerprint = state.credentialFingerprint;
  const watched = github.repo.listWatchedRepos(spaceId);

  let webhookConfigured = 0;
  let webhookActive = 0;
  let webhookInactive = 0;
  let webhookUnknown = 0;
  let lastWebhookAt: number | null = null;
  let lastCheckedAt: number | null = null;
  let reactionTrackedPullRequests = 0;
  let inaccessiblePollingRepos = 0;
  let partialPollingRepos = 0;
  let neverPolledRepos = 0;
  let stalePollingRepos = 0;
  let staleReactionRepos = 0;
  let lastPollAt: number | null = null;
  let lastReactionActivityAt: number | null = null;
  const webhookErrors: GitHubHealthSnapshot['webhook']['errors'] = [];
  const staleWindow =
    intervalMs > 0
      ? Math.max(intervalMs * REACTION_STALE_INTERVALS, REACTION_STALE_MIN_MS)
      : REACTION_STALE_MIN_MS;

  for (const repo of watched) {
    if (!repo.enabled) continue;
    if (repo.webhookEnabled) {
      webhookConfigured++;
      if (repo.webhookActive === true) webhookActive++;
      else if (repo.webhookActive === false) webhookInactive++;
      else webhookUnknown++;
      if (repo.lastWebhookAt && (lastWebhookAt === null || repo.lastWebhookAt > lastWebhookAt)) {
        lastWebhookAt = repo.lastWebhookAt;
      }
      if (
        repo.webhookLastCheckedAt &&
        (lastCheckedAt === null || repo.webhookLastCheckedAt > lastCheckedAt)
      ) {
        lastCheckedAt = repo.webhookLastCheckedAt;
      }
      if (repo.webhookLastError) {
        webhookErrors.push({
          owner: repo.owner,
          repo: repo.repo,
          error: repo.webhookLastError,
          at: repo.webhookLastCheckedAt,
        });
      }
    }
    const isPollingRepo = repo.pollingEnabled;
    const repoInaccessible = isPollingRepo && Boolean(repo.pollCursor?.lastPollError);
    const trackedPrs = isPollingRepo ? (repo.pollCursor?.recentPullRequestNumbers?.length ?? 0) : 0;
    reactionTrackedPullRequests += trackedPrs;
    if (repoInaccessible) {
      inaccessiblePollingRepos++;
    }
    if (isPollingRepo && repo.pollCursor?.lastPartialPollError) {
      partialPollingRepos++;
    }
    const pollFingerprint = repo.pollCursor?.lastPollCredentialFingerprint;
    const accessVerified = pollFingerprint === currentCredentialFingerprint;
    const provenLastPollAt = accessVerified ? repo.lastPollAt : null;
    if (isPollingRepo && !provenLastPollAt && !repo.pollCursor?.lastPollError) {
      neverPolledRepos++;
    }
    if (
      isPollingRepo &&
      provenLastPollAt &&
      !repo.pollCursor?.lastPollError &&
      now - provenLastPollAt > staleWindow
    ) {
      stalePollingRepos++;
    }
    if (
      isPollingRepo &&
      !repoInaccessible &&
      provenLastPollAt &&
      (lastPollAt === null || provenLastPollAt > lastPollAt)
    ) {
      lastPollAt = provenLastPollAt;
    }
    const reactionAt = isPollingRepo ? (repo.pollCursor?.lastReactionPollAt ?? null) : null;
    if (
      trackedPrs > 0 &&
      reactionAt !== null &&
      (lastReactionActivityAt === null || reactionAt > lastReactionActivityAt)
    ) {
      lastReactionActivityAt = reactionAt;
    }
    if (
      isPollingRepo &&
      trackedPrs > 0 &&
      (reactionAt === null || now - reactionAt > staleWindow)
    ) {
      staleReactionRepos++;
    }
  }

  const rateLimitInfo = state.rateLimit;
  const recentCutoff = now - HEALTH_RECENT_ERROR_WINDOW_MS;
  const recentDeliveries = (
    github.eventStore?.listDeliveryLog({
      spaceId,
      status: 'failed',
      source: 'github',
      limit: 5,
    }) ?? []
  ).filter((delivery) => delivery.updatedAt >= recentCutoff);
  const recentErrorTotal =
    github.eventStore?.countDeliveryLog({
      spaceId,
      status: 'failed',
      source: 'github',
      updatedSince: recentCutoff,
    }) ?? 0;

  const eventTypeBuckets =
    github.eventStore?.listEventCountsByTopic({
      spaceId,
      source: 'github',
      since: recentCutoff,
    }) ?? [];
  const eventTypeAccumulators = GITHUB_HEALTH_EVENT_TYPES.reduce(
    (acc, { key }) => {
      acc[key] = { count: 0, lastAt: 0 };
      return acc;
    },
    {} as Record<GitHubHealthEventTypeKey, { count: number; lastAt: number }>
  );
  for (const bucket of eventTypeBuckets) {
    const suffix = bucket.topic.slice(bucket.topic.lastIndexOf('.') + 1);
    const type = TOPIC_SUFFIX_TO_HEALTH_TYPE[suffix];
    if (!type) continue;
    const acc = eventTypeAccumulators[type];
    acc.count += bucket.count;
    if (bucket.lastAt > acc.lastAt) acc.lastAt = bucket.lastAt;
  }
  const eventTypes = GITHUB_HEALTH_EVENT_TYPES.map(({ key, label }) => ({
    type: key,
    label,
    count: eventTypeAccumulators[key].count,
    lastAt: eventTypeAccumulators[key].lastAt > 0 ? eventTypeAccumulators[key].lastAt : null,
  }));

  return {
    source: 'github',
    spaceId,
    timestamp: now,
    token,
    polling: {
      globallyEnabled,
      intervalMs,
      active: state.pollingActive,
      pollingRepoCount: github.repo.listPollingRepos(spaceId).length,
      inaccessibleRepoCount: inaccessiblePollingRepos,
      partialErrorRepoCount: partialPollingRepos,
      neverPolledRepoCount: neverPolledRepos,
      stalePollingRepoCount: stalePollingRepos,
      lastPollAt,
    },
    rateLimit: {
      limited: now < state.rateLimitedUntil,
      until: state.rateLimitedUntil,
      fromRetryAfter: state.rateLimitedFromRetryAfter,
      remaining:
        rateLimitInfo && Number.isFinite(rateLimitInfo.remaining) ? rateLimitInfo.remaining : null,
      resetAt: rateLimitInfo && rateLimitInfo.resetAt ? rateLimitInfo.resetAt : null,
      observedAt: state.rateLimitObservedAt,
    },
    webhook: {
      total: watched.length,
      configured: webhookConfigured,
      active: webhookActive,
      inactive: webhookInactive,
      unknown: webhookUnknown,
      deliveryEnabled: state.webhookDeliveryEnabled,
      lastWebhookAt,
      lastCheckedAt,
      errors: webhookErrors,
    },
    reactions: {
      trackedPullRequests: reactionTrackedPullRequests,
      lastActivityAt: lastReactionActivityAt,
      staleRepoCount: staleReactionRepos,
    },
    recentErrors: recentDeliveries.map((delivery) => ({
      eventId: delivery.event.id,
      deliveryKey: delivery.deliveryKey,
      topic: delivery.event.topic,
      agentName: delivery.agentName,
      failureReason: delivery.failureReason,
      updatedAt: delivery.updatedAt,
      occurredAt: delivery.event.occurredAt,
    })),
    recentErrorTotal,
    eventTypes,
    repositories: watched.map((repo) => ({
      owner: repo.owner,
      repo: repo.repo,
      enabled: repo.enabled,
      webhookEnabled: repo.webhookEnabled,
      webhookActive: repo.webhookActive,
      webhookAutoRegistered: repo.webhookAutoRegistered,
      pollingEnabled: repo.pollingEnabled,
      lastWebhookAt: repo.lastWebhookAt,
      webhookLastCheckedAt: repo.webhookLastCheckedAt,
      lastPollAt: repo.lastPollAt,
      webhookLastError: repo.webhookLastError,
      lastPollError: repo.pollCursor?.lastPollError ?? null,
      lastPartialPollError: repo.pollCursor?.lastPartialPollError ?? null,
      reactionTrackedPullRequests: repo.pollCursor?.recentPullRequestNumbers?.length ?? 0,
    })),
  };
}
