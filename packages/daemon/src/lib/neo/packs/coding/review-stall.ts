import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoPackStuck } from '../../pack-contract.ts';
import type { CodingPrState } from './pr-ledger.ts';
import { NUDGE_STEPS } from '../../nudge.ts';
import { CODING_PR_FRESH_MS, STATE_TEXT } from './pr-sweep.ts';
import { type CodingWaitLimits, codingPrWait, codingWaited } from './wait-limits.ts';
import { codingReviewMatches } from './review.ts';
import type { CodingPrComment } from './review-stall-worker.ts';

const MINUTE = 60_000;
const CODING_REVIEW_FAILED_MS = 30 * MINUTE;

type WaitingPr = {
  url: string;
  state: CodingPrState | null;
  head: string | null;
  since: number | null;
  readAt: number | null;
};
type StallPolicy = { reviewBot?: string; mergeBy?: 'owner' | 'daemon' };
type Waiting = {
  url: string;
  state: CodingPrState;
  head: string;
  since: number;
  wait: 'review' | 'author' | 'draft';
};
type Failure = { at: number; text: string } | null;

function admitWaitingPr(
  { url, state, head, since, readAt }: WaitingPr,
  { mergeBy }: StallPolicy,
  now: number
): { value: Waiting } | { reason: null } {
  const wait = codingPrWait(state, mergeBy);
  return state &&
    head &&
    since !== null &&
    now - (readAt ?? 0) <= CODING_PR_FRESH_MS &&
    (wait === 'review' || wait === 'author' || wait === 'draft')
    ? { value: { url, state, head, since, wait } }
    : { reason: null };
}

function reportedFailure(
  { head, wait }: Waiting,
  comments: readonly CodingPrComment[],
  { reviewBot }: StallPolicy
): Failure {
  if (wait !== 'review') return null;
  const own = comments.filter((comment) => codingReviewMatches(comment, reviewBot));
  const status = own.find(({ body }) => body.includes(head.slice(0, 7)));
  const run = status?.body.split('\n').findLast((line) => line.includes(head.slice(0, 7)));
  if (!status || !run || !/\bfailed\b/i.test(run)) return null;
  const said = own.find(
    ({ at, body }) => /could not complete/i.test(body) && Math.abs(at - status.at) <= MINUTE
  );
  return { at: status.at, text: (said?.body ?? run).trim().slice(0, 300) };
}

function planStall(
  { url, state, head, since, wait }: Waiting,
  failure: Failure,
  limits: CodingWaitLimits,
  now: number
): { value: NeoPackStuck } | { reason: null } {
  const due = Math.min(
    since + limits[wait] * (wait === 'author' ? NUDGE_STEPS : 1),
    failure ? Math.max(since, failure.at) + CODING_REVIEW_FAILED_MS : Infinity
  );
  if (now < due) return { reason: null };
  const reported = failure ? ` The review bot reported: "${failure.text}".` : '';
  const [is, next] = {
    review: ['waiting for a review verdict', 'get this head reviewed again'],
    author: [STATE_TEXT[state], 'move it on'],
    draft: ['a draft without a push', 'finish it or close it'],
  }[wait];
  return {
    value: {
      since: due,
      detail: `${url} has been ${is} for ${codingWaited(now - since)} on head ${head.slice(0, 7)}.${reported} Continue its worker to ${next}`,
    },
  };
}

export const planCodingPrStall = (superpipe({})('coding.plan-pr-stall') as PipelineAPI)
  .input(['pr', 'comments', 'policy', 'limits', 'now'])
  .pipe(admitWaitingPr, ['pr', 'policy', 'now'], 'result:stall')
  .pipe(reportedFailure, ['stall', 'comments', 'policy'], 'failure')
  .pipe(planStall, ['stall', 'failure', 'limits', 'now'], 'result:stall')
  .end('stall') as (
  pr: WaitingPr,
  comments: readonly CodingPrComment[],
  policy: StallPolicy,
  limits: CodingWaitLimits,
  now: number
) => NeoPackStuck | null;
