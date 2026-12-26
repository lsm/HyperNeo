import { checkRunTopicAction } from '../../../../daemon/src/lib/external-events/github/github-check-run-fields.ts';
import {
  asObject,
  type GitHubPollingRepo,
  getNumber,
  getString,
  idString,
  isBotActor,
  type NormalizedGitHubEvent,
  normalizeGitHubCheckRun,
  parseGitHubTimestamp,
  prEvent,
  prUrl,
  truncateBody,
  userFrom,
} from '../../../../daemon/src/lib/external-events/github/github-normalizer.ts';

export function repoFromPayload(payload: Record<string, unknown>): { owner: string; repo: string } {
  const repository = asObject(payload.repository);
  const owner = asObject(repository.owner);
  const fullName = getString(repository.full_name);
  const [fullOwner, fullRepo] = fullName.split('/');
  return {
    owner: getString(owner.login, fullOwner ?? ''),
    repo: getString(repository.name, fullRepo ?? ''),
  };
}

function checkPullRequestNumbers(subject: unknown): number[] {
  const prs = asObject(subject).pull_requests;
  if (!Array.isArray(prs)) return [];
  const numbers: number[] = [];
  for (const pr of prs) {
    const number = getNumber(asObject(pr).number);
    if (number && !numbers.includes(number)) numbers.push(number);
  }
  return numbers;
}

export function normalizeGitHubWebhookEvents(
  eventType: string,
  deliveryId: string,
  payload: unknown,
  unscopedOwner?: number
): NormalizedGitHubEvent[] {
  if (eventType !== 'check_run' && eventType !== 'check_suite') {
    const single = normalizeGitHubWebhook(eventType, deliveryId, payload);
    return single ? [single] : [];
  }
  const root = asObject(payload);
  const common = {
    repo: repoFromPayload(root),
    deliveryId,
    rawPayload: payload,
    sender: root.sender,
  };
  const subject = eventType === 'check_run' ? root.check_run : root.check_suite;
  const prNumbers = checkPullRequestNumbers(subject);
  const owner = unscopedOwner ?? prNumbers[0];
  return prNumbers
    .map((prNumber) => {
      const prScopedDedupe = prNumber !== owner;
      return eventType === 'check_run'
        ? normalizeGitHubCheckRun({
            ...common,
            checkRun: subject,
            source: 'webhook',
            prNumber,
            prScopedDedupe,
          })
        : normalizeGitHubCheckSuite({ ...common, checkSuite: subject, prNumber, prScopedDedupe });
    })
    .filter((event): event is NormalizedGitHubEvent => event !== null);
}

export function normalizeGitHubWebhook(
  eventType: string,
  deliveryId: string,
  payload: unknown
): NormalizedGitHubEvent | null {
  const root = asObject(payload);
  if (eventType === 'check_run') {
    return normalizeGitHubCheckRun({
      repo: repoFromPayload(root),
      checkRun: root.check_run,
      source: 'webhook',
      deliveryId,
      rawPayload: payload,
      sender: root.sender,
    });
  }
  if (eventType === 'check_suite') {
    return normalizeGitHubCheckSuite({
      repo: repoFromPayload(root),
      checkSuite: root.check_suite,
      deliveryId,
      rawPayload: payload,
      sender: root.sender,
    });
  }
  if (eventType === 'branch_protection_rule') {
    return normalizeGitHubBranchProtectionRule({
      repo: repoFromPayload(root),
      rule: root.rule,
      action: getString(root.action),
      sender: root.sender,
      deliveryId,
      rawPayload: payload,
    });
  }
  if (eventType === 'merge_group') {
    return normalizeGitHubMergeGroup({
      repo: repoFromPayload(root),
      mergeGroup: root.merge_group,
      action: getString(root.action),
      source: 'webhook',
      deliveryId,
      rawPayload: payload,
      sender: root.sender,
    });
  }
  if (
    eventType !== 'issue_comment' &&
    eventType !== 'pull_request_review' &&
    eventType !== 'pull_request_review_comment' &&
    eventType !== 'pull_request_review_thread' &&
    eventType !== 'pull_request'
  ) {
    return null;
  }
  const action = getString(root.action, 'unknown');
  const repo = repoFromPayload(root);
  const sender = userFrom(root.sender);
  let prNumber = 0;
  let actor = sender;
  let initiatorLogin: string | undefined;
  let body = '';
  let externalUrl = '';
  let externalId = `${eventType}:${deliveryId}`;
  let occurredAt = Date.now();
  let title = '';
  let commentId = '';
  let nodeId = '';
  let extraPayload: Record<string, unknown> = {};

  if (eventType === 'issue_comment') {
    const issue = asObject(root.issue);
    if (!asObject(issue.pull_request).url) return null;
    const comment = asObject(root.comment);
    actor = userFrom(comment.user ?? root.sender);
    if (action === 'deleted') initiatorLogin = userFrom(root.sender ?? comment.user).login;
    prNumber = getNumber(issue.number);
    body = getString(comment.body);
    commentId = idString(comment.id);
    nodeId = getString(comment.node_id);
    externalId = `issue_comment:${commentId || deliveryId}:${action}`;
    externalUrl = getString(comment.html_url, prUrl(repo.owner, repo.repo, prNumber));
    occurredAt = parseGitHubTimestamp(comment.updated_at ?? comment.created_at);
    title = `PR #${prNumber} comment`;
    extraPayload = {
      title,
      commentId,
      commentNodeId: nodeId,
      replyHandle: commentId ? { kind: 'issue_comment', commentId } : undefined,
    };
  } else if (eventType === 'pull_request_review') {
    const pr = asObject(root.pull_request);
    const review = asObject(root.review);
    const reviewer = userFrom(review.user ?? root.sender);
    actor = action === 'dismissed' ? userFrom(root.sender ?? review.user) : reviewer;
    prNumber = getNumber(pr.number);
    body = getString(review.body);
    const reviewId = idString(review.id);
    nodeId = getString(review.node_id);
    externalId = `review:${reviewId || deliveryId}:${action}`;
    externalUrl = getString(
      review.html_url,
      getString(pr.html_url, prUrl(repo.owner, repo.repo, prNumber))
    );
    occurredAt = parseGitHubTimestamp(review.submitted_at ?? review.updated_at);
    title = `PR #${prNumber} review ${getString(review.state, action)}`;
    extraPayload = {
      title,
      reviewId,
      reviewNodeId: nodeId,
      state: getString(review.state).toUpperCase(),
      reviewer: reviewer.login,
      reviewerBot: isBotActor(reviewer.login, reviewer.type),
      submittedAt: getString(review.submitted_at),
      commitId: getString(review.commit_id) || undefined,
    };
  } else if (eventType === 'pull_request_review_comment') {
    const pr = asObject(root.pull_request);
    const comment = asObject(root.comment);
    actor = userFrom(comment.user ?? root.sender);
    if (action === 'deleted') initiatorLogin = userFrom(root.sender ?? comment.user).login;
    prNumber = getNumber(pr.number);
    body = getString(comment.body);
    commentId = idString(comment.in_reply_to_id ?? comment.id);
    nodeId = getString(comment.node_id);
    const eventCommentId = idString(comment.id);
    externalId = `review_comment:${eventCommentId || deliveryId}:${action}`;
    externalUrl = getString(
      comment.html_url,
      getString(pr.html_url, prUrl(repo.owner, repo.repo, prNumber))
    );
    occurredAt = parseGitHubTimestamp(comment.updated_at ?? comment.created_at);
    title = `PR #${prNumber} inline review comment`;
    extraPayload = {
      title,
      commentId,
      commentNodeId: nodeId,
      replyHandle: commentId ? { kind: 'pull_request_review_comment', commentId } : undefined,
      path: getString(comment.path),
      line: getNumber(comment.line) || undefined,
      side: getString(comment.side),
      startLine: getNumber(comment.start_line) || undefined,
      startSide: getString(comment.start_side),
      originalLine: getNumber(comment.original_line) || undefined,
      originalSide: getString(comment.original_side),
      inReplyToId: getNumber(comment.in_reply_to_id) || undefined,
      pullRequestReviewId: getNumber(comment.pull_request_review_id) || undefined,
      commitId: getString(comment.commit_id) || undefined,
    };
  } else if (eventType === 'pull_request_review_thread') {
    const pr = asObject(root.pull_request);
    const thread = asObject(root.thread);
    nodeId = getString(thread.node_id);
    const comments = Array.isArray(thread.comments) ? thread.comments : [];
    const rootComment = asObject(comments[0]);
    actor = userFrom(root.sender);
    prNumber = getNumber(pr.number);
    body = getString(rootComment.body);
    commentId = idString(rootComment.id);
    externalId = `pull_request_review_thread:${nodeId || deliveryId}:${action}:${deliveryId}`;
    externalUrl = getString(
      rootComment.html_url,
      getString(pr.html_url, prUrl(repo.owner, repo.repo, prNumber))
    );
    occurredAt = parseGitHubTimestamp(
      pr.updated_at ?? rootComment.updated_at ?? rootComment.created_at
    );
    title = `PR #${prNumber} review thread ${action}`;
    extraPayload = {
      title,
      threadId: nodeId,
      resolveHandle: nodeId ? { kind: 'pull_request_review_thread', threadId: nodeId } : undefined,
      commentNodeId: getString(rootComment.node_id),
      replyHandle: commentId ? { kind: 'pull_request_review_comment', commentId } : undefined,
      path: getString(rootComment.path),
      line: getNumber(rootComment.line) || undefined,
      side: getString(rootComment.side),
      startLine: getNumber(rootComment.start_line) || undefined,
      startSide: getString(rootComment.start_side),
      originalLine: getNumber(rootComment.original_line) || undefined,
      originalSide: getString(rootComment.original_side),
      originalStartLine: getNumber(rootComment.original_start_line) || undefined,
      commitId: getString(rootComment.commit_id) || undefined,
    };
  } else {
    const pr = asObject(root.pull_request);
    actor = userFrom(root.sender ?? pr.user);
    prNumber = getNumber(pr.number);
    body = getString(pr.body);
    externalId = `pull_request:${getNumber(pr.id) || prNumber}:${action}:${deliveryId}`;
    externalUrl = getString(pr.html_url, prUrl(repo.owner, repo.repo, prNumber));
    occurredAt = parseGitHubTimestamp(pr.updated_at ?? pr.created_at);
    title = `PR #${prNumber} ${action}`;
    nodeId = getString(pr.node_id);
    extraPayload = {
      title: getString(pr.title, title),
      state: getString(pr.state),
      headSha: getString(asObject(pr.head).sha),
      merged: typeof pr.merged === 'boolean' ? pr.merged : undefined,
      draft: typeof pr.draft === 'boolean' ? pr.draft : undefined,
    };
  }
  if (!repo.owner || !repo.repo || !prNumber) return null;
  return prEvent({
    deliveryId,
    source: 'webhook',
    eventType,
    action,
    repo,
    prNumber,
    actor,
    initiatorLogin,
    body,
    summary: `${title} by ${actor.login}${body ? `: ${truncateBody(body)}` : ''}`,
    externalUrl,
    externalId,
    commentId,
    nodeId,
    occurredAt,
    rawPayload: payload,
    payload: extraPayload,
  });
}

export function normalizeGitHubStatus(params: {
  repo: GitHubPollingRepo;
  status: unknown;
  prNumber: number;
  source: 'webhook' | 'polling';
  deliveryId: string;
  rawPayload: unknown;
  sender?: unknown;
}): NormalizedGitHubEvent | null {
  const status = asObject(params.status);
  const state = getString(status.state);
  if (!state) return null;
  const prNumber = params.prNumber;
  const repo = params.repo;
  if (!repo.owner || !repo.repo || !prNumber) return null;
  const id = getNumber(status.id);
  const context = getString(status.name, getString(status.context));
  const description = getString(status.description);
  const targetUrl = getString(status.target_url);
  const sha = getString(status.sha, getString(asObject(status.commit).sha));
  const sender = userFrom(params.sender);
  const occurredAt = parseGitHubTimestamp(status.updated_at ?? status.created_at);
  const identity = id ? String(id) : `${sha}:${context}`;
  const externalId = `status:${identity}:${state}:${prNumber}`;
  const label = context || 'status';
  const body = `${label} ${state}${description ? `: ${description}` : ''}`;
  const htmlUrl = targetUrl || prUrl(repo.owner, repo.repo, prNumber);
  return prEvent({
    deliveryId: params.deliveryId,
    source: params.source,
    eventType: 'status',
    action: state,
    repo,
    prNumber,
    actor: sender,
    body,
    summary: `PR #${prNumber} status ${state}${context ? ` (${context})` : ''} by ${sender.login}`,
    externalUrl: htmlUrl,
    externalId,
    occurredAt,
    rawPayload: params.rawPayload,
    payload: {
      state,
      description,
      targetUrl,
      context,
      sha,
      statusId: id || undefined,
    },
  });
}

export function normalizeGitHubCheckSuite(params: {
  repo: GitHubPollingRepo;
  checkSuite: unknown;
  deliveryId: string;
  rawPayload: unknown;
  sender?: unknown;
  prNumber?: number;
  prScopedDedupe?: boolean;
}): NormalizedGitHubEvent | null {
  const checkSuite = asObject(params.checkSuite);
  const action = getString(asObject(params.rawPayload).action);
  if (action !== 'completed') return null;
  const status = getString(checkSuite.status, 'completed');
  if (status !== 'completed') return null;
  const conclusion = getString(checkSuite.conclusion);
  const topicAction = checkRunTopicAction(conclusion);
  if (!topicAction || topicAction === 'skipped') return null;
  const prs = Array.isArray(checkSuite.pull_requests) ? checkSuite.pull_requests : [];
  const pr = asObject(prs[0]);
  const prNumber = params.prNumber ?? getNumber(pr.number);
  const repo = params.repo;
  if (!repo.owner || !repo.repo || !prNumber) return null;
  const id = getNumber(checkSuite.id);
  if (!id) return null;
  const sender = userFrom(params.sender);
  const headSha = getString(checkSuite.head_sha);
  const appName = getString(asObject(checkSuite.app).name);
  const htmlUrl = prUrl(repo.owner, repo.repo, prNumber);
  const occurredAt = parseGitHubTimestamp(checkSuite.updated_at ?? checkSuite.created_at);
  const updatedAt = getString(checkSuite.updated_at);
  const suiteId = updatedAt
    ? `check_suite:${id}:${conclusion}:${updatedAt}`
    : `check_suite:${id}:${conclusion}`;
  const externalId = params.prScopedDedupe ? `${suiteId}:${prNumber}` : suiteId;
  const body = `check suite concluded with ${conclusion}`;
  return prEvent({
    deliveryId: params.deliveryId,
    source: 'webhook',
    eventType: 'check_suite',
    action: topicAction,
    repo,
    prNumber,
    prUrl: htmlUrl,
    actor: sender,
    body,
    summary: `PR #${prNumber} check suite ${topicAction} by ${sender.login}: ${truncateBody(body)}`,
    externalUrl: htmlUrl,
    externalId,
    occurredAt,
    rawPayload: params.rawPayload,
    payload: { suiteId: id, conclusion, headSha, app: appName },
  });
}

export function normalizeGitHubDeployment(params: {
  repo: GitHubPollingRepo;
  deployment: unknown;
  source: 'webhook' | 'polling';
  deliveryId: string;
  rawPayload: unknown;
  sender?: unknown;
  prNumber?: number;
}): NormalizedGitHubEvent | null {
  const deployment = asObject(params.deployment);
  const repo = params.repo;
  const prNumber = params.prNumber ?? 0;
  const id = getNumber(deployment.id);
  if (!repo.owner || !repo.repo || !prNumber || !id) return null;
  const action = getString(asObject(params.rawPayload).action, 'created');
  const environment = getString(deployment.environment);
  const ref = getString(deployment.ref);
  const sha = getString(deployment.sha);
  const task = getString(deployment.task);
  const description = getString(deployment.description);
  const creator = userFrom(deployment.creator ?? params.sender);
  const occurredAt = parseGitHubTimestamp(deployment.created_at ?? deployment.updated_at);
  const externalId = `deployment:${id}:${action}:${prNumber}`;
  const body = description || `deployment${environment ? ` to ${environment}` : ''}`;
  return prEvent({
    deliveryId: params.deliveryId,
    source: params.source,
    eventType: 'deployment',
    action,
    repo,
    prNumber,
    actor: creator,
    body,
    summary: `PR #${prNumber} deployment${environment ? ` to ${environment}` : ''} ${action} by ${creator.login}`,
    externalId,
    occurredAt,
    rawPayload: params.rawPayload,
    payload: {
      deploymentId: id,
      environment,
      ref,
      sha,
      task,
      description,
      creator: creator.login,
    },
  });
}

export function normalizeGitHubDeploymentStatus(params: {
  repo: GitHubPollingRepo;
  deploymentStatus: unknown;
  deployment?: unknown;
  source: 'webhook' | 'polling';
  deliveryId: string;
  rawPayload: unknown;
  sender?: unknown;
  prNumber?: number;
}): NormalizedGitHubEvent | null {
  const status = asObject(params.deploymentStatus);
  const repo = params.repo;
  const prNumber = params.prNumber ?? 0;
  const id = getNumber(status.id);
  if (!repo.owner || !repo.repo || !prNumber || !id) return null;
  const state = getString(status.state);
  if (!state) return null;
  if (state === 'inactive') return null;
  const deployment = asObject(params.deployment ?? status.deployment);
  const environment = getString(status.environment, getString(deployment.environment));
  const ref = getString(deployment.ref);
  const sha = getString(deployment.sha);
  const deploymentId = getNumber(deployment.id);
  const description = getString(status.description);
  const targetUrl = getString(status.target_url);
  const environmentUrl = getString(status.environment_url);
  const logUrl = getString(status.log_url);
  const creator = userFrom(status.creator ?? params.sender);
  const occurredAt = parseGitHubTimestamp(status.created_at ?? status.updated_at);
  const externalId = `deployment_status:${id}:${state}:${prNumber}`;
  const externalUrl =
    targetUrl || environmentUrl || logUrl || prUrl(repo.owner, repo.repo, prNumber);
  const body = description || `deployment ${state}`;
  return prEvent({
    deliveryId: params.deliveryId,
    source: params.source,
    eventType: 'deployment_status',
    action: state,
    repo,
    prNumber,
    actor: creator,
    body,
    summary: `PR #${prNumber} deployment_status ${state}${
      environment ? ` (${environment})` : ''
    } by ${creator.login}`,
    externalUrl,
    externalId,
    occurredAt,
    rawPayload: params.rawPayload,
    payload: {
      deploymentStatusId: id,
      state,
      webhookAction: getString(asObject(params.rawPayload).action, 'created'),
      environment,
      description,
      targetUrl,
      environmentUrl,
      logUrl,
      ref,
      sha,
      deploymentId: deploymentId || undefined,
      creator: creator.login,
    },
  });
}

function sanitizeBranchTopicSegment(branch: string): string {
  return branch.replace(/[^a-zA-Z0-9_-]/g, '-');
}

export function normalizeGitHubBranchProtectionRule(params: {
  repo: { owner: string; repo: string };
  rule: unknown;
  action: string;
  sender?: unknown;
  deliveryId: string;
  rawPayload: unknown;
}): NormalizedGitHubEvent | null {
  const rule = asObject(params.rule);
  const repo = params.repo;
  if (!repo.owner || !repo.repo) return null;
  const branchName = getString(rule.name);
  if (!branchName) return null;
  const ruleId = getNumber(rule.id);
  const action = params.action || 'unknown';
  const sender = userFrom(params.sender);
  const title = `Branch protection rule "${branchName}" ${action}`;
  const changedFields = Object.keys(asObject(asObject(params.rawPayload).changes));
  const body = changedFields.length ? changedFields.join(', ') : '';
  const entityId = sanitizeBranchTopicSegment(branchName);
  const externalId = `branch_protection_rule:${branchName}:${action}:${params.deliveryId}`;
  const repoUrl = `https://github.com/${repo.owner}/${repo.repo}`;
  const externalUrl = `${repoUrl}/settings/branches`;
  const occurredAt = parseGitHubTimestamp(rule.updated_at ?? rule.created_at);
  const requiredChecks = Array.isArray(rule.required_status_checks)
    ? (rule.required_status_checks as unknown[])
        .map((check) => {
          const ctx = asObject(check).context;
          return typeof ctx === 'string' ? ctx : typeof check === 'string' ? check : '';
        })
        .filter((check): check is string => check !== '')
    : undefined;
  return prEvent({
    deliveryId: params.deliveryId,
    source: 'webhook',
    eventType: 'branch_protection_rule',
    action,
    repo,
    entityId,
    prNumber: 0,
    prUrl: repoUrl,
    actor: sender,
    body,
    summary: `${title} by ${sender.login}${body ? `: ${truncateBody(body)}` : ''}`,
    externalUrl,
    externalId,
    occurredAt,
    rawPayload: params.rawPayload,
    payload: {
      title,
      ruleId: ruleId ? String(ruleId) : undefined,
      ruleName: branchName,
      adminEnforced: typeof rule.admin_enforced === 'boolean' ? rule.admin_enforced : undefined,
      requiredStatusChecksEnforcementLevel:
        getString(rule.required_status_checks_enforcement_level) || undefined,
      pullRequestReviewsEnforcementLevel:
        getString(rule.pull_request_reviews_enforcement_level) || undefined,
      requiredApprovingReviewCount:
        typeof rule.required_approving_review_count === 'number'
          ? rule.required_approving_review_count
          : undefined,
      requireCodeOwnerReview:
        typeof rule.require_code_owner_review === 'boolean'
          ? rule.require_code_owner_review
          : undefined,
      requiredConversationResolutionLevel:
        getString(rule.required_conversation_resolution_level) || undefined,
      linearHistoryRequirementEnforcementLevel:
        getString(rule.linear_history_requirement_enforcement_level) || undefined,
      strictRequiredStatusChecksPolicy:
        typeof rule.strict_required_status_checks_policy === 'boolean'
          ? rule.strict_required_status_checks_policy
          : undefined,
      requiredStatusChecks: requiredChecks?.length ? requiredChecks : undefined,
      changedFields: changedFields.length ? changedFields : undefined,
    },
  });
}

function parseMergeQueuePrNumber(headRef: string): number {
  const match = headRef.match(/\/pr-(\d+)-[^/]+$/);
  return match ? Number(match[1]) : 0;
}

export function normalizeGitHubMergeGroup(params: {
  repo: GitHubPollingRepo;
  mergeGroup: unknown;
  action: string;
  source: 'webhook' | 'polling';
  deliveryId: string;
  rawPayload: unknown;
  sender?: unknown;
}): NormalizedGitHubEvent | null {
  if (params.action !== 'checks_requested' && params.action !== 'destroyed') return null;
  const group = asObject(params.mergeGroup);
  const headSha = getString(group.head_sha);
  if (!headSha) return null;
  const repo = params.repo;
  if (!repo.owner || !repo.repo) return null;
  const headRef = getString(group.head_ref);
  const prNumber = parseMergeQueuePrNumber(headRef);
  if (!prNumber) return null;
  const sender = userFrom(params.sender);
  const headCommit = asObject(group.head_commit);
  const baseRef = getString(group.base_ref);
  const baseSha = getString(group.base_sha);
  const occurredAt = parseGitHubTimestamp(headCommit.timestamp);
  const externalId = `merge_group:${prNumber}:${headSha}:${params.action}`;
  const summary =
    params.action === 'checks_requested'
      ? `PR #${prNumber} entered the merge queue`
      : `PR #${prNumber} merge group destroyed`;
  return prEvent({
    deliveryId: params.deliveryId,
    source: params.source,
    eventType: 'merge_group',
    action: params.action,
    repo,
    prNumber,
    actor: sender,
    body: '',
    summary,
    externalId,
    occurredAt,
    rawPayload: params.rawPayload,
    payload: {
      headSha,
      headRef,
      baseRef,
      baseSha,
      headCommitId: getString(headCommit.id),
    },
  });
}
