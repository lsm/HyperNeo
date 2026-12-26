import type { ExternalEvent } from '../types.ts';
import { Logger } from '../../logger.ts';
import { checkRunTopicAction } from './github-check-run-fields.ts';

const log = new Logger('github-normalizer');

export type GitHubEventKind =
  | 'issue_comment'
  | 'pull_request_review'
  | 'pull_request_review_comment'
  | 'pull_request_review_thread'
  | 'pull_request'
  | 'check_run'
  | 'status'
  | 'check_suite'
  | 'reaction'
  | 'deployment'
  | 'deployment_status'
  | 'branch_protection_rule'
  | 'merge_group';

export interface NormalizedGitHubEvent {
  deliveryId: string;
  dedupeKey: string;
  source: 'webhook' | 'polling';
  eventType: GitHubEventKind;
  action: string;
  repoOwner: string;
  repoName: string;
  entityId: string;
  prNumber: number;
  prUrl: string;
  actor: string;
  actorType: string;
  initiatorLogin?: string;
  body: string;
  summary: string;
  externalUrl: string;
  externalId: string;
  commentId: string;
  nodeId: string;
  occurredAt: number;
  rawPayload: unknown;
  payload?: Record<string, unknown>;
}

export interface GitHubPollingRepo {
  owner: string;
  repo: string;
}

export function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

export function getString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

export function getNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' ? value : fallback;
}

export function idString(value: unknown): string {
  const id = getNumber(value);
  return id ? String(id) : '';
}

export function parseGitHubTimestamp(value: unknown): number {
  const raw = getString(value);
  const parsed = raw ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function parseRepoFromUrl(url: string): GitHubPollingRepo | null {
  const apiMatch = url.match(/\/repos\/([^/]+)\/([^/]+)(?:\/|$)/);
  if (apiMatch) {
    const [, owner, repo] = apiMatch;
    if (owner && repo) return { owner, repo };
  }
  const htmlMatch = url.match(/github\.com\/(?!repos\/)([^/]+)\/([^/]+)(?:\/|$)/);
  if (htmlMatch) {
    const [, owner, repo] = htmlMatch;
    if (owner && repo) return { owner, repo };
  }
  return null;
}

function resolvePollingRepo(
  watched: GitHubPollingRepo,
  obj: Record<string, unknown>
): GitHubPollingRepo {
  const apiUrl = getString(obj.url);
  const htmlUrl = getString(obj.html_url);
  const payloadRepo = parseRepoFromUrl(apiUrl) ?? parseRepoFromUrl(htmlUrl);
  if (!payloadRepo) return watched;

  const differs =
    payloadRepo.owner.toLowerCase() !== watched.owner.toLowerCase() ||
    payloadRepo.repo.toLowerCase() !== watched.repo.toLowerCase();
  if (differs) {
    log.warn('Payload repo differs from watched repo; using payload repo', {
      watched: `${watched.owner}/${watched.repo}`,
      payload: `${payloadRepo.owner}/${payloadRepo.repo}`,
    });
  }
  return payloadRepo;
}

export function userFrom(value: unknown): { login: string; type: string } {
  const user = asObject(value);
  return { login: getString(user.login, 'unknown'), type: getString(user.type, 'User') };
}

export function truncateBody(body: string): string {
  const singleLine = body.replace(/\s+/g, ' ').trim();
  return singleLine.length > 240 ? `${singleLine.slice(0, 237)}...` : singleLine;
}

export function prUrl(owner: string, repo: string, number: number): string {
  return `https://github.com/${owner}/${repo}/pull/${number}`;
}

export function isBotActor(login: string, type: string): boolean {
  return type === 'Bot' || login.endsWith('[bot]');
}

type PrEventInput = Pick<
  NormalizedGitHubEvent,
  | 'deliveryId'
  | 'source'
  | 'eventType'
  | 'action'
  | 'prNumber'
  | 'body'
  | 'summary'
  | 'externalId'
  | 'occurredAt'
  | 'rawPayload'
  | 'payload'
> &
  Partial<
    Pick<
      NormalizedGitHubEvent,
      'entityId' | 'prUrl' | 'initiatorLogin' | 'externalUrl' | 'commentId' | 'nodeId'
    >
  > & { repo: GitHubPollingRepo; actor: { login: string; type: string } };

export function prEvent(input: PrEventInput): NormalizedGitHubEvent {
  const { repo, actor, prNumber, externalId } = input;
  const link = input.prUrl ?? prUrl(repo.owner, repo.repo, prNumber);
  return {
    deliveryId: input.deliveryId,
    dedupeKey: `${repo.owner.toLowerCase()}/${repo.repo.toLowerCase()}:${externalId}`,
    source: input.source,
    eventType: input.eventType,
    action: input.action,
    repoOwner: repo.owner,
    repoName: repo.repo,
    entityId: input.entityId ?? String(prNumber),
    prNumber,
    prUrl: link,
    actor: actor.login,
    actorType: actor.type,
    ...('initiatorLogin' in input ? { initiatorLogin: input.initiatorLogin } : {}),
    body: input.body,
    summary: input.summary,
    externalUrl: input.externalUrl ?? link,
    externalId,
    commentId: input.commentId ?? '',
    nodeId: input.nodeId ?? '',
    occurredAt: input.occurredAt,
    rawPayload: input.rawPayload,
    payload: input.payload,
  };
}

export function normalizeGitHubPollingRow(
  watched: GitHubPollingRepo,
  row: unknown,
  endpointKey: string
): NormalizedGitHubEvent | null {
  const obj = asObject(row);
  const apiUrl = getString(obj.url);
  const htmlUrl = getString(obj.html_url);
  let prNumber = 0;
  if (endpointKey === 'issue_comments') {
    const issue = asObject(obj.issue);
    const issuePullRequest = asObject(issue.pull_request);
    const issueUrl = getString(obj.issue_url);
    if (!issuePullRequest.url && !htmlUrl.includes('/pull/')) return null;
    const issueMatch = issueUrl.match(/\/issues\/(\d+)/);
    prNumber = getNumber(issue.number, issueMatch ? Number(issueMatch[1]) : 0);
  } else {
    const prMatch = htmlUrl.match(/\/pull\/(\d+)/) ?? apiUrl.match(/\/pulls\/(\d+)/);
    prNumber = prMatch ? Number(prMatch[1]) : getNumber(obj.number);
  }
  if (!prNumber) return null;
  const repo = resolvePollingRepo(watched, obj);
  const user = userFrom(obj.user);
  const causalInitiator = endpointKey !== 'pulls';
  let eventType: GitHubEventKind = 'pull_request';
  if (endpointKey === 'issue_comments') eventType = 'issue_comment';
  if (endpointKey === 'review_comments') eventType = 'pull_request_review_comment';
  const commentId =
    endpointKey === 'review_comments'
      ? idString(obj.in_reply_to_id ?? obj.id)
      : endpointKey === 'issue_comments'
        ? idString(obj.id)
        : '';
  const nodeId = getString(obj.node_id);
  const id = getNumber(obj.id) || prNumber;
  const updatedAt = parseGitHubTimestamp(obj.updated_at ?? obj.created_at);
  const headSha = endpointKey === 'pulls' ? getString(asObject(obj.head).sha) : '';
  const dedupeVersion =
    endpointKey === 'pulls'
      ? headSha || String(updatedAt)
      : getString(obj.updated_at ?? obj.created_at);
  const dedupeSuffix = dedupeVersion ? `:${dedupeVersion}` : '';
  return prEvent({
    deliveryId: `poll:${eventType}:${id}${dedupeSuffix}`,
    source: 'polling',
    eventType,
    action: 'polled',
    repo,
    prNumber,
    actor: user,
    initiatorLogin: causalInitiator ? undefined : '',
    body: getString(obj.body),
    summary: `PR #${prNumber} ${eventType} by ${user.login}: ${truncateBody(getString(obj.body, getString(obj.title)))}`,
    externalUrl: htmlUrl || prUrl(repo.owner, repo.repo, prNumber),
    externalId: `${eventType}:${id}${dedupeSuffix}`,
    commentId,
    nodeId,
    occurredAt: updatedAt,
    rawPayload: row,
    payload: buildPollingPayload(eventType, obj),
  });
}

function buildPollingPayload(
  eventType: GitHubEventKind,
  obj: Record<string, unknown>
): Record<string, unknown> {
  if (eventType === 'issue_comment') {
    const commentId = idString(obj.id);
    return {
      title: `PR comment`,
      commentId,
      commentNodeId: getString(obj.node_id),
      replyHandle: commentId ? { kind: 'issue_comment', commentId } : undefined,
    };
  }
  if (eventType === 'pull_request_review_comment') {
    const commentId = idString(obj.in_reply_to_id ?? obj.id);
    const nodeId = getString(obj.node_id);
    return {
      title: `Inline review comment`,
      commentId,
      commentNodeId: nodeId,
      replyHandle: commentId ? { kind: 'pull_request_review_comment', commentId } : undefined,
      path: getString(obj.path),
      line: getNumber(obj.line) || undefined,
      side: getString(obj.side),
      startLine: getNumber(obj.start_line) || undefined,
      startSide: getString(obj.start_side),
      originalLine: getNumber(obj.original_line) || undefined,
      originalSide: getString(obj.original_side),
      inReplyToId: getNumber(obj.in_reply_to_id) || undefined,
      pullRequestReviewId: getNumber(obj.pull_request_review_id) || undefined,
    };
  }
  if (eventType === 'pull_request') {
    return {
      title: getString(obj.title),
      state: getString(obj.state),
      headSha: getString(asObject(obj.head).sha),
      merged:
        typeof obj.merged === 'boolean'
          ? obj.merged
          : typeof obj.merged_at === 'string' && obj.merged_at !== '',
      mergedAt: getString(obj.merged_at) || undefined,
      draft: typeof obj.draft === 'boolean' ? obj.draft : undefined,
    };
  }
  return {};
}

export function normalizeGitHubCheckRun(params: {
  repo: GitHubPollingRepo;
  checkRun: unknown;
  source: 'webhook' | 'polling';
  deliveryId: string;
  rawPayload: unknown;
  sender?: unknown;
  prNumber?: number;
  prScopedDedupe?: boolean;
}): NormalizedGitHubEvent | null {
  const checkRun = asObject(params.checkRun);
  if (params.source === 'webhook') {
    const action = getString(asObject(params.rawPayload).action);
    if (action !== 'completed') return null;
  }
  const status = getString(checkRun.status, params.source === 'webhook' ? 'completed' : '');
  if (status !== 'completed') return null;
  const conclusion = getString(checkRun.conclusion);
  const topicAction = checkRunTopicAction(conclusion);
  if (!topicAction) return null;
  const prs = Array.isArray(checkRun.pull_requests) ? checkRun.pull_requests : [];
  const pr = asObject(prs[0]);
  const prNumber = params.prNumber ?? getNumber(pr.number);
  const repo = params.repo;
  if (!repo.owner || !repo.repo || !prNumber) return null;
  const id = getNumber(checkRun.id);
  if (!id) return null;
  const sender = userFrom(params.sender);
  const actor = params.source === 'webhook' ? sender : userFrom(checkRun.app ?? params.sender);
  const name = getString(checkRun.name, 'check run');
  const headSha = getString(checkRun.head_sha);
  const htmlUrl = getString(checkRun.html_url, prUrl(repo.owner, repo.repo, prNumber));
  const occurredAt = parseGitHubTimestamp(
    checkRun.completed_at ?? checkRun.updated_at ?? checkRun.started_at
  );
  const externalId = params.prScopedDedupe
    ? `check_run:${id}:${conclusion}:${prNumber}`
    : `check_run:${id}:${conclusion}`;
  const shared = {
    deliveryId: params.deliveryId,
    source: params.source,
    eventType: 'check_run' as const,
    action: topicAction,
    repo,
    prNumber,
    actor,
    externalUrl: htmlUrl,
    externalId,
    occurredAt,
    rawPayload: params.rawPayload,
  };
  if (params.source === 'webhook') {
    const body = `${name} concluded with ${conclusion}`;
    return prEvent({
      ...shared,
      body,
      summary: `PR #${prNumber} check ${topicAction} by ${actor.login}: ${truncateBody(body)}`,
      payload: { checkName: name, conclusion, runUrl: htmlUrl },
    });
  }
  return prEvent({
    ...shared,
    body: conclusion,
    summary: `PR #${prNumber} check ${name} ${conclusion}`,
    payload: {
      checkRunId: id,
      name,
      checkName: name,
      conclusion,
      status,
      headSha,
      runUrl: htmlUrl,
    },
  });
}

export function normalizeGitHubReaction(
  watched: GitHubPollingRepo,
  prNumber: number,
  reaction: unknown
): NormalizedGitHubEvent | null {
  const obj = asObject(reaction);
  const id = getNumber(obj.id);
  if (!id || !prNumber) return null;
  const user = userFrom(obj.user);
  const createdAt = getString(obj.created_at);
  const occurredAt = parseGitHubTimestamp(createdAt);
  const repoFullName = `${watched.owner}/${watched.repo}`;
  const content = getString(obj.content);
  return prEvent({
    deliveryId: `poll:reaction:${id}`,
    source: 'polling',
    eventType: 'reaction',
    action: 'added',
    repo: watched,
    prNumber,
    actor: user,
    body: content,
    summary: `PR #${prNumber} reaction ${content} by ${user.login}`,
    externalId: `reaction:${id}`,
    occurredAt,
    rawPayload: reaction,
    payload: {
      type: 'reaction',
      content,
      user: user.login,
      userType: user.type,
      createdAt,
      prNumber,
      repo: repoFullName,
    },
  });
}

export function normalizeGitHubMergeConflict(params: {
  repo: GitHubPollingRepo;
  pullRequest: unknown;
  prNumber: number;
  conflicting: boolean;
  mergeable: boolean | null;
  mergeableState: string;
  sequence: number;
  deliveryId: string;
}): NormalizedGitHubEvent | null {
  const watched = params.repo;
  const prNumber = params.prNumber;
  if (!watched.owner || !watched.repo || !prNumber) return null;
  const pr = asObject(params.pullRequest);
  const repo = resolvePollingRepo(watched, pr);
  const author = userFrom(pr.user);
  const occurredAt = Date.now();
  const action = params.conflicting ? 'merge_conflict' : 'merge_conflict_resolved';
  const externalId = `merge_conflict:${prNumber}:${params.conflicting ? 'conflict' : 'resolved'}:${params.sequence}`;
  const summary = params.conflicting
    ? `PR #${prNumber} has merge conflicts with the base branch`
    : `PR #${prNumber} merge conflicts with the base branch resolved`;
  return prEvent({
    deliveryId: params.deliveryId,
    source: 'polling',
    eventType: 'pull_request',
    action,
    repo,
    prNumber,
    actor: author,
    initiatorLogin: '',
    body: '',
    summary,
    externalUrl: getString(pr.html_url, prUrl(repo.owner, repo.repo, prNumber)),
    externalId,
    nodeId: getString(pr.node_id),
    occurredAt,
    rawPayload: params.pullRequest,
    payload: {
      title: summary,
      state: params.conflicting ? 'conflicting' : 'clean',
      mergeable: params.mergeable,
      mergeableState: params.mergeableState,
      headSha: getString(asObject(pr.head).sha),
    },
  });
}

const REVIEW_VERDICT_STATES = new Set(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED']);

export function normalizeGitHubReview(
  watched: GitHubPollingRepo,
  prNumber: number,
  review: unknown
): NormalizedGitHubEvent | null {
  const obj = asObject(review);
  const id = getNumber(obj.id);
  if (!id || !prNumber) return null;
  const state = getString(obj.state).toUpperCase();
  if (!REVIEW_VERDICT_STATES.has(state)) return null;
  const repo = resolvePollingRepo(watched, obj);
  if (!repo.owner || !repo.repo) return null;
  const user = userFrom(obj.user);
  const submittedAt = getString(obj.submitted_at);
  const body = getString(obj.body);
  const title = `PR #${prNumber} review ${state}`;
  const nodeId = getString(obj.node_id);
  const commitId = getString(obj.commit_id);
  return prEvent({
    deliveryId: `poll:review:${id}`,
    source: 'polling',
    eventType: 'pull_request_review',
    action: 'submitted',
    repo,
    prNumber,
    actor: user,
    body,
    summary: `${title} by ${user.login}${body ? `: ${truncateBody(body)}` : ''}`,
    externalUrl: getString(obj.html_url, prUrl(repo.owner, repo.repo, prNumber)),
    externalId: `review:${id}:submitted`,
    nodeId,
    occurredAt: parseGitHubTimestamp(submittedAt),
    rawPayload: review,
    payload: {
      title,
      reviewId: String(id),
      reviewNodeId: nodeId,
      state,
      reviewer: user.login,
      reviewerType: user.type,
      reviewerBot: isBotActor(user.login, user.type),
      submittedAt,
      commitId: commitId || undefined,
    },
  });
}

export interface GitHubTopicParts {
  resource: string;
  entityId: string;
  action: string;
}

export function mapEventType(
  kind: GitHubEventKind,
  action: string,
  entityId: string
): GitHubTopicParts {
  switch (kind) {
    case 'issue_comment':
      return { resource: 'pull_request', entityId, action: `comment_${action}` };
    case 'pull_request_review':
      return { resource: 'pull_request', entityId, action: `review_${action}` };
    case 'pull_request_review_comment':
      return { resource: 'pull_request', entityId, action: `review_comment_${action}` };
    case 'pull_request_review_thread':
      return { resource: 'pull_request', entityId, action: `thread_${action}` };
    case 'reaction':
      return { resource: 'pull_request', entityId, action: `reaction_${action}` };
    case 'check_run':
      return { resource: 'pull_request', entityId, action: `check_${action}` };
    case 'status':
      return { resource: 'pull_request', entityId, action: `status_${action}` };
    case 'check_suite':
      return { resource: 'pull_request', entityId, action: `suite_${action}` };
    case 'pull_request':
      return {
        resource: 'pull_request',
        entityId,
        action: PR_TRANSITION_TOPIC[action] ?? action,
      };
    case 'deployment':
      return { resource: 'pull_request', entityId, action: `deployment_${action}` };
    case 'deployment_status':
      return { resource: 'pull_request', entityId, action: `deployment_status_${action}` };
    case 'branch_protection_rule':
      return { resource: 'repo', entityId, action: `branch_protection_${action}` };
    case 'merge_group':
      return { resource: 'pull_request', entityId, action: `merge_group_${action}` };
  }
}

const PR_TRANSITION_TOPIC: Record<string, string> = {
  converted_to_draft: 'draft_opened',
  ready_for_review: 'ready_for_review',
  enqueued: 'enqueued',
  dequeued: 'dequeued',
};

export function toExternalEvent(spaceId: string, event: NormalizedGitHubEvent): ExternalEvent {
  const repoOwner = event.repoOwner.toLowerCase();
  const repoName = event.repoName.toLowerCase();
  const { resource, entityId, action } = mapEventType(
    event.eventType,
    event.action,
    event.entityId
  );

  return {
    id: crypto.randomUUID(),
    spaceId,
    topic: `github/${repoOwner}/${repoName}/${resource}/${entityId}.${action}`,
    occurredAt: event.occurredAt,
    ingestedAt: Date.now(),
    source: 'github',
    sourceEventId: event.deliveryId,
    summary: event.summary,
    externalUrl: event.externalUrl || event.prUrl,
    payload: {
      eventType: event.eventType,
      action: event.action,
      source: event.source,
      prUrl: event.prUrl,
      prNumber: event.prNumber,
      entityId: event.entityId,
      repoOwner,
      repoName,
      deliveryId: event.deliveryId,
      externalId: event.externalId,
      actor: event.actor,
      actorType: event.actorType,
      body: event.body,
      commentId: event.commentId,
      nodeId: event.nodeId,
      rawPayload: event.rawPayload,
      ...event.payload,
    },
    dedupeKey: event.dedupeKey,
  };
}
