import {
  normalizeGitHubCheckRun,
  normalizeGitHubDeployment,
  normalizeGitHubDeploymentStatus,
  normalizeGitHubMergeConflict,
  normalizeGitHubMergeGroup,
  normalizeGitHubPollingRow,
  normalizeGitHubReaction,
  normalizeGitHubReview,
  normalizeGitHubStatus,
  normalizeGitHubWebhook,
  normalizeGitHubWebhookEvents,
} from '../../../../src/lib/external-events/github/github-normalizer';

const repo = { owner: 'Acme', repo: 'Widgets' };
const at = '2026-01-02T03:04:05Z';
const user = { login: 'dev', type: 'User' };
const repository = { name: 'Widgets', full_name: 'Acme/Widgets', owner: { login: 'Acme' } };
const hook = (body: Record<string, unknown>) => ({ repository, sender: user, ...body });
const pr = { id: 11, number: 7, node_id: 'PR_1', title: 'T', state: 'open', updated_at: at };
const comment = { id: 101, node_id: 'C_1', body: 'hi\n there', user, updated_at: at };
const api = 'https://api.github.com/repos/Acme/Widgets';
const suite = {
  id: 5,
  status: 'completed',
  conclusion: 'failure',
  head_sha: 'abc',
  updated_at: at,
  pull_requests: [{ number: 7 }, { number: 8 }],
};
const run = { ...suite, name: 'ci', completed_at: at, app: { slug: 'x', login: 'app' } };
const delivery = { repo, source: 'webhook' as const, deliveryId: 'd1', sender: user };

/** One event from every place the normalizer builds one, in a fixed order. */
export function githubNormalizerCases() {
  const webhooks = [
    [
      'issue_comment',
      { action: 'created', issue: { number: 7, pull_request: { url: 'u' } }, comment },
    ],
    [
      'issue_comment',
      { action: 'deleted', issue: { number: 7, pull_request: { url: 'u' } }, comment },
    ],
    [
      'pull_request_review',
      { action: 'submitted', pull_request: pr, review: { id: 3, user, submitted_at: at } },
    ],
    ['pull_request_review_comment', { action: 'created', pull_request: pr, comment }],
    [
      'pull_request_review_thread',
      { action: 'resolved', pull_request: pr, thread: { node_id: 'RT_1', comments: [comment] } },
    ],
    ['pull_request', { action: 'opened', pull_request: pr }],
    ['check_run', { action: 'completed', check_run: run }],
    ['check_suite', { action: 'completed', check_suite: suite }],
    [
      'branch_protection_rule',
      {
        action: 'edited',
        rule: { id: 2, name: 'release/*', updated_at: at },
        changes: { admin_enforced: {} },
      },
    ],
    [
      'merge_group',
      {
        action: 'checks_requested',
        merge_group: {
          head_sha: 'abc',
          head_ref: 'q/pr-7-abc',
          head_commit: { id: 'abc', timestamp: at },
        },
      },
    ],
  ] as const;
  const rows = [
    [
      'issue_comments',
      {
        ...comment,
        html_url: 'https://github.com/Acme/Widgets/pull/7#c',
        issue_url: `${api}/issues/7`,
      },
    ],
    ['review_comments', { ...comment, url: `${api}/pulls/7/comments/101`, html_url: '' }],
    ['pulls', { ...pr, user, head: { sha: 'abc' }, url: `${api}/pulls/7` }],
  ] as const;
  return [
    ...webhooks.map(([type, body]) => normalizeGitHubWebhook(type, 'd1', hook(body))),
    ...normalizeGitHubWebhookEvents(
      'check_run',
      'd1',
      hook({ action: 'completed', check_run: run })
    ),
    ...rows.map(([endpoint, row]) => normalizeGitHubPollingRow(repo, row, endpoint)),
    normalizeGitHubCheckRun({ ...delivery, source: 'polling', checkRun: run, rawPayload: run }),
    normalizeGitHubStatus({
      ...delivery,
      prNumber: 7,
      rawPayload: {},
      status: { id: 4, state: 'failure', context: 'ci', sha: 'abc', updated_at: at },
    }),
    normalizeGitHubDeployment({
      ...delivery,
      prNumber: 7,
      rawPayload: {},
      deployment: { id: 6, environment: 'prod', creator: user, created_at: at },
    }),
    normalizeGitHubDeploymentStatus({
      ...delivery,
      prNumber: 7,
      rawPayload: {},
      deploymentStatus: { id: 9, state: 'success', creator: user, created_at: at },
    }),
    normalizeGitHubMergeGroup({
      ...delivery,
      action: 'destroyed',
      rawPayload: {},
      mergeGroup: { head_sha: 'abc', head_ref: 'q/pr-7-abc', head_commit: { timestamp: at } },
    }),
    normalizeGitHubReaction(repo, 7, { id: 12, user, content: '+1', created_at: at }),
    ...[true, false].map((conflicting) =>
      normalizeGitHubMergeConflict({
        repo,
        pullRequest: pr,
        prNumber: 7,
        conflicting,
        mergeable: !conflicting,
        mergeableState: 's',
        sequence: 1,
        deliveryId: 'd1',
      })
    ),
    normalizeGitHubReview(repo, 7, {
      id: 3,
      state: 'approved',
      user,
      body: 'ok',
      submitted_at: at,
    }),
  ].map((event) => ({ keys: Object.keys(event ?? {}), event }));
}
