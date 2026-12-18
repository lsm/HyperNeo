import type { NeoTodoCheck } from '@hyperneo/shared/types/neo-ask';
import type { NeoTodoCheckResult } from '../../pack-contract.ts';
import { codingApprovalUrl } from './pr-approved.ts';
import { runCodingGh, type LedgerQuotaRun } from './ledger-quota.ts';
import { codingMergeGithubSchemas as schema } from './merge-operation.ts';

export type CodingReview = {
  state: string;
  commit_id: string;
  html_url: string;
  user: { login: string } | null;
};

const login = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .replace(/\[bot\]$/, '');

export function codingReviewedParams(check: NeoTodoCheck) {
  const { url, head, by } = check.params;
  const pr = codingApprovalUrl(url);
  return pr &&
    typeof head === 'string' &&
    /^[0-9a-f]{40}$/.test(head) &&
    typeof by === 'string' &&
    login(by)
    ? { pr, head, by: login(by) }
    : null;
}

export function codingReviewedDoneWhen(check: NeoTodoCheck): string | null {
  const params = codingReviewedParams(check);
  return params ? `${check.params.url} has a review by ${params.by} on head ${params.head}` : null;
}

export function codingReviewedResult(
  check: NeoTodoCheck,
  reviews: readonly CodingReview[] | null
): NeoTodoCheckResult {
  const params = codingReviewedParams(check);
  const found =
    params &&
    reviews?.find(
      (review) =>
        review.commit_id === params.head &&
        !['PENDING', 'DISMISSED'].includes(review.state) &&
        !!review.user &&
        login(review.user.login) === params.by
    );
  return found
    ? { done: true, evidence: `${found.html_url} reviewed ${params.head} (${found.state}).` }
    : { done: false, evidence: null };
}

export async function readCodingReviews(
  check: NeoTodoCheck,
  run: LedgerQuotaRun = runCodingGh
): Promise<readonly CodingReview[] | null> {
  const pr = codingReviewedParams(check)?.pr;
  if (!pr) return null;
  const result = await run(
    [
      'gh',
      'api',
      '--hostname',
      pr.host,
      '--paginate',
      '--slurp',
      `repos/${pr.owner}/${pr.repo}/pulls/${pr.number}/reviews`,
    ],
    'core'
  ).catch(() => null);
  const reviews = schema.Reviews.safeParse(result?.ok ? result.data : null);
  return reviews.success ? reviews.data.flat() : null;
}
