import superpipe, { type PipelineAPI } from 'superpipe';
import type { NeoPackStuck } from '../../pack-contract.ts';
import type { CodingPrState } from './pr-ledger.ts';
import { CODING_PR_FRESH_MS } from './pr-sweep.ts';
import { codingReviewMatches } from './review.ts';
import type { CodingPrComment } from './review-stall-worker.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const CODING_REVIEW_SILENT_MS = 2 * HOUR;
const CODING_REVIEW_FAILED_MS = 30 * MINUTE;

type WaitingReview = {
  url: string;
  state: CodingPrState | null;
  head: string | null;
  since: number | null;
  readAt: number | null;
};
type Waiting = { url: string; head: string; since: number };
type Failure = { at: number; text: string } | null;

function admitWaitingReview(pr: WaitingReview, now: number): { value: Waiting } | { reason: null } {
  const { url, state, head, since, readAt } = pr;
  return state === 'waiting_review' &&
    head &&
    since !== null &&
    now - (readAt ?? 0) <= CODING_PR_FRESH_MS
    ? { value: { url, head, since } }
    : { reason: null };
}

function reportedFailure(
  { head }: Waiting,
  comments: readonly CodingPrComment[],
  bot?: string
): Failure {
  const own = comments.filter((comment) => codingReviewMatches(comment, bot));
  const status = own.find(({ body }) => body.includes(head.slice(0, 7)));
  const run = status?.body.split('\n').findLast((line) => line.includes(head.slice(0, 7)));
  if (!status || !run || !/\bfailed\b/i.test(run)) return null;
  const said = own.find(
    ({ at, body }) => /could not complete/i.test(body) && Math.abs(at - status.at) <= MINUTE
  );
  return { at: status.at, text: (said?.body ?? run).trim().slice(0, 300) };
}

function waited(ms: number): string {
  const hours = Math.floor(ms / HOUR);
  if (hours >= 24) return `${Math.floor(hours / 24)} d ${hours % 24} h`;
  return hours ? `${hours} h` : `${Math.floor(ms / MINUTE)} min`;
}

function planStall(
  { url, head, since }: Waiting,
  failure: Failure,
  now: number
): { value: NeoPackStuck } | { reason: null } {
  const due = Math.min(
    since + CODING_REVIEW_SILENT_MS,
    failure ? Math.max(since, failure.at) + CODING_REVIEW_FAILED_MS : Infinity
  );
  if (now < due) return { reason: null };
  const reported = failure ? ` The review bot reported: "${failure.text}".` : '';
  return {
    value: {
      since: due,
      detail: `${url} has waited for a review verdict on head ${head.slice(0, 7)} for ${waited(now - since)}.${reported} Continue its worker to get this head reviewed again`,
    },
  };
}

export const planCodingReviewStall = (superpipe({})('coding.plan-review-stall') as PipelineAPI)
  .input(['pr', 'comments', 'reviewBot', 'now'])
  .pipe(admitWaitingReview, ['pr', 'now'], 'result:stall')
  .pipe(reportedFailure, ['stall', 'comments', 'reviewBot'], 'failure')
  .pipe(planStall, ['stall', 'failure', 'now'], 'result:stall')
  .end('stall') as (
  pr: WaitingReview,
  comments: readonly CodingPrComment[],
  reviewBot: string | undefined,
  now: number
) => NeoPackStuck | null;
