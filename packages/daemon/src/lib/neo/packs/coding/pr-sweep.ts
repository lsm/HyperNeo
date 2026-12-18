import { createHash } from 'node:crypto';
import superpipe, { type PipelineAPI } from 'superpipe';
import { codingRepoWatched } from './watched-repos.ts';
import { gatewayFor } from '../../../../storage/db-gateway/db-gateway.ts';
import { defineRepositoryOp } from '../../../../storage/db-gateway/db-op.ts';
import { NUDGE_STEPS, planNudge } from '../../nudge.ts';
import type { WorkRef } from '../../../drivers/types.ts';
import { Logger } from '../../../logger.ts';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import { JobQueueRepository } from '../../../../storage/repositories/job-queue-repository.ts';
import { type CodingAttend, codingPrHeadEvent } from './attention.ts';
import { CodingPrLedgerRepository, type CodingPrState } from './pr-ledger.ts';
import { CodingStageFactsRepository, codingCrossModelFindings } from './stage-facts.ts';
import { readCodingReviewThreads } from './connector-review-thread-reader.ts';
import { codingPrKey } from './pr-key.ts';
import {
  codingPrAdriftCard,
  codingPrAdriftCardId,
  planCodingPrAdriftCard,
} from './pr-adrift-card.ts';
import { type CodingPrAdriftCards } from './pr-adrift-write.ts';
import {
  CODING_PR_REMINDER_GAPS,
  type CodingPrCaretaker,
  planCodingPrCaretaker,
  planCodingReminder,
} from './pr-reminder.ts';
import { codingMarkAdrift, codingReminderStates } from './pr-reminder-worker.ts';
import { readCodingTodoClaims } from './unowned-claims-worker.ts';
import {
  type CodingWaitLimits,
  codingPrWait,
  codingWaited,
  readCodingWaitLimits,
} from './wait-limits.ts';

export const CODING_PR_FRESH_MS = 15 * 60_000;
export const CODING_MANUAL_MERGE_NEXT_STEP =
  'Complete all required merge gates, re-read the head, then squash-merge manually with --match-head-commit and the full approved head SHA.';

const log = new Logger('NeoPrSweep');

export type CodingSweepRow = {
  repo: string;
  number: number;
  title: string;
  head: string;
  state: CodingPrState;
  stateSince: number;
  readAt: number;
  nudges: number;
  owner: WorkRef | null;
  caretaker: CodingPrCaretaker;
  adriftSince: number | null;
  closed: boolean;
  mergeBy?: 'owner' | 'daemon';
  findings?: string[];
  limits: CodingWaitLimits;
};

export type CodingSweepDeps = {
  host: string;
  human?(key: string, text: string): Promise<boolean>;
  tell(
    ref: WorkRef,
    key: string,
    text: string,
    pr?: string,
    findings?: readonly string[]
  ): Promise<boolean | 'gone'>;
  wake(key: string, text: string): Promise<boolean>;
  neoSessionId?(): string | null | Promise<string | null>;
  cards?: CodingPrAdriftCards;
};

export const STATE_TEXT: Partial<Record<CodingPrState, string>> = {
  approved_green: 'approved and green',
  dirty: 'in conflict with its base',
  failing: 'failing CI',
  changes_requested: 'waiting on requested changes',
  waiting_review: 'waiting for review',
  approved_pending: 'approved with CI still pending',
  waiting_ci: 'waiting for CI',
  waiting_cross_review: 'waiting for a cross-model review',
};

const codingPrAwaitsReviewOrCi = (state: CodingPrState | null) =>
  ['review', 'ci'].includes(codingPrWait(state) ?? '');

export const codingPrStillChased = (state: CodingPrState | null, nudges: number) =>
  state !== null &&
  !!STATE_TEXT[state] &&
  (codingPrAwaitsReviewOrCi(state) || nudges < NUDGE_STEPS);

const NEXT_STEP: Partial<Record<CodingPrState, string>> = {
  approved_green: CODING_MANUAL_MERGE_NEXT_STEP,
  dirty: 'Merge the base branch in, resolve the conflicts and push.',
  failing: 'Fix the failing CI and push.',
  changes_requested: 'Address the review and push.',
};

function admitCodingPrNudge(row: CodingSweepRow, now: number) {
  const wait = codingPrWait(row.state, row.mergeBy);
  return !wait ||
    wait === 'review' ||
    wait === 'draft' ||
    now - row.readAt > CODING_PR_FRESH_MS ||
    ((!row.owner || row.caretaker.by === 'neo') && wait !== 'crossReview' && wait !== 'human')
    ? { reason: null }
    : { value: { author: wait === 'author', limit: row.limits[wait] } };
}

export function planCodingPrAdrift(row: CodingSweepRow, now: number): number | null {
  const wait = codingPrWait(row.state, row.mergeBy);
  const past = !!wait && now - row.stateSince >= row.limits[wait];
  if (row.closed) return null;
  if (now - row.readAt > CODING_PR_FRESH_MS) return row.adriftSince;
  if (row.caretaker.by === 'todo') return null;
  if (row.caretaker.by === 'worker')
    return past && (wait === 'review' || wait === 'draft') ? (row.adriftSince ?? now) : null;
  return row.adriftSince ?? (past && wait !== 'human' && wait !== 'crossReview' ? now : null);
}

function dueCodingPrNudge(
  { stateSince: since, nudges }: CodingSweepRow,
  { author, limit }: { author: boolean; limit: number },
  now: number
) {
  const nudge = author
    ? planNudge({ since, nudges }, now, limit)
    : nudges < NUDGE_STEPS && now - since >= limit
      ? { kind: 'escalate' as const, nudges: NUDGE_STEPS }
      : null;
  return nudge ? { value: nudge } : { reason: null };
}

export const planCodingPrNudge = (superpipe({})('coding.plan-pr-nudge') as PipelineAPI)
  .input(['row', 'now'])
  .pipe(admitCodingPrNudge, ['row', 'now'], 'result:nudge')
  .pipe(dueCodingPrNudge, ['row', 'nudge', 'now'], 'result:nudge')
  .end('nudge') as (row: CodingSweepRow, now: number) => ReturnType<typeof planNudge>;

const minutesSince = (row: CodingSweepRow, now: number) =>
  Math.round((now - row.stateSince) / 60_000);

const owned = (ref: WorkRef) => `${ref.adapter}:${ref.id}${ref.daemon ? `@${ref.daemon}` : ''}`;

const TRUNCATED = ' … (truncated; ask Neo for the full cross-model review of this head)';

export function codingFindingsText(findings: readonly string[] = [], budget = Infinity): string {
  const text = findings.length ? ` Review findings: ${findings.join(' ')}` : '';
  if (text.length <= budget) return text;
  if (budget <= TRUNCATED.length) return '';
  const kept = text.slice(0, budget - TRUNCATED.length);
  return `${kept.isWellFormed() ? kept : kept.slice(0, -1)}${TRUNCATED}`;
}

export const codingReviewKey = (findings: readonly string[] = []) =>
  findings.length ? ':review' : '';

export const codingDeliveryKey = (key: string) =>
  key.length <= 200
    ? key
    : `${key.slice(0, 100)}:${createHash('sha256').update(key).digest('hex')}`;

export const codingFailingReviewKey = (
  row: Pick<CodingSweepRow, 'repo' | 'number' | 'head' | 'findings'>
) =>
  codingDeliveryKey(
    `neo-pr-event:${row.repo}#${row.number}:${row.head}:failing:review:${createHash('sha256')
      .update(JSON.stringify([...new Set(row.findings)].sort()))
      .digest('hex')}`
  );

export const codingFailingReviewReceiptKey = (key: string, owner: WorkRef) =>
  codingDeliveryKey(
    `${key}:owner:${JSON.stringify([owner.adapter, owner.id, owner.daemon ?? null])}`
  );

export const codingFailingText = (
  row: Pick<CodingSweepRow, 'repo' | 'number' | 'title' | 'head'>
) =>
  `${row.repo}#${row.number} "${row.title}" has failing CI on head ${row.head.slice(0, 7)}. Fix it and push.`;

function codingPrNudgeText(row: CodingSweepRow, now: number): string {
  return `${row.repo}#${row.number} "${row.title}" has been ${STATE_TEXT[row.state] ?? row.state} for ${minutesSince(row, now)} min on head ${row.head.slice(0, 7)}. ${NEXT_STEP[row.state] ?? ''}`;
}

function codingPrEscalationText(row: CodingSweepRow, url: string): string {
  const since = new Date(row.stateSince).toISOString();
  const wait = codingPrWait(row.state);
  const pr = `PR sweep: ${url} "${row.title}"`;
  const head = `on head ${row.head.slice(0, 7)}`;
  if (wait === 'human')
    return `${pr} has been waiting for human review or sign-off for ${codingWaited(row.limits.human)} ${head}. Remind the human.`;
  if (row.state === 'waiting_cross_review')
    return `${pr} has been ${STATE_TEXT[row.state]} for ${codingWaited(row.limits.crossReview)} ${head}. Assign a Review by a different model than its Agent line (a non-Claude reviewer for a Claude author) with neo.coding.assign. If the body has no valid Agent line, have its author add Agent: <exact model id> (effort: <effort>) via <harness> first; without it no review counts.`;
  if (wait === 'ci')
    return `${pr} has been ${STATE_TEXT[row.state]} for ${codingWaited(row.limits.ci)} ${head} with no CI result. Read the head's workflow runs: if a run failed to start or sits queued, have its owner ${owned(row.owner!)} push an empty commit to start CI again; if CI is still running, leave it.`;
  return `${pr} has been ${STATE_TEXT[row.state] ?? row.state} since ${since} ${head}, and its owner ${owned(row.owner!)} could not be reached or has made no progress. Reassign it to a free session.${row.state === 'approved_green' ? ' If its owner is gone, complete the required merge gates before a SHA-pinned manual merge.' : ''}`;
}

function codingPrAdriftText(row: CodingSweepRow, url: string, told: number): string {
  const since = new Date(row.adriftSince ?? row.stateSince).toISOString();
  const who =
    row.caretaker.by === 'worker'
      ? `its owner ${owned(row.owner!)} is not moving it on`
      : 'nobody is looking after it';
  return `PR adrift: ${url} "${row.title}" has been ${STATE_TEXT[row.state] ?? row.state} on head ${row.head.slice(0, 7)}, and ${who} (adrift since ${since}; reminder ${told + 1}). Give it to a worker with neo.todo.add, add it to the step of the worker that has it with neo.todo.edit addUrls, or close it.`;
}

async function remindCodingPrAdrift(
  repo: CodingPrSweepRepository,
  deps: Pick<CodingSweepDeps, 'host' | 'neoSessionId' | 'cards'> & {
    attend: CodingAttend;
  },
  row: CodingSweepRow,
  now: number
): Promise<void> {
  const url = codingPrUrl(deps.host, row);
  const card =
    row.adriftSince === null
      ? null
      : ((await deps.cards?.read(codingPrAdriftCardId(url, row.adriftSince))) ?? null);
  const { adriftSince, quiet, retire } = planCodingPrAdriftCard(
    card,
    planCodingPrAdrift(row, now),
    row.head,
    now
  );
  if (retire && card) await deps.cards?.retire(card, now);
  if (adriftSince !== row.adriftSince) await repo.markAdriftLater(row, adriftSince);
  const neoSessionId = await deps.neoSessionId?.();
  if (quiet || adriftSince === null || !neoSessionId || now - row.readAt > CODING_PR_FRESH_MS)
    return;
  const episode = { ...row, adriftSince };
  const subject = `${row.repo}#${row.number}@${adriftSince}`;
  const states = await repo.reminderStatesLater({
    kind: 'coding.pr_adrift',
    subject,
    neoSessionId,
  });
  const plan = planCodingReminder(states, CODING_PR_REMINDER_GAPS, now);
  if (plan.send === 'card')
    await deps.cards?.open(
      codingPrAdriftCardId(url, adriftSince),
      url,
      neoSessionId,
      codingPrAdriftCard(url, row.title, row.head),
      now
    );
  if (plan.send !== 'reminder') return;
  const got = states.filter(({ state }) => state === 'got').length;
  await deps
    .attend({
      kind: 'coding.pr_adrift',
      subject: { type: 'pr', id: subject },
      since: adriftSince,
      identityText: plan.identityText,
      facts: { text: codingPrAdriftText(episode, url, got) },
    })
    .catch(() => false);
}

export class CodingPrSweepRepository {
  constructor(private readonly db: Database) {}

  rowsAsync(): Promise<CodingSweepRow[]> {
    return gatewayFor(this.db).call(codingSweepReads, 'rows');
  }

  rows(): CodingSweepRow[] {
    const claims = readCodingTodoClaims(this.db);
    return (
      this.db
        .prepare(
          `SELECT repo, number, title, head, state, state_since AS stateSince, read_at AS readAt,
                  nudges, owner, adrift_since AS adriftSince, closed_at IS NOT NULL AS closed,
                  EXISTS (SELECT 1 FROM work_sessions w WHERE w.archived = 1
                    AND w.adapter = owner ->> '$.adapter' AND w.id = owner ->> '$.id'
                    AND owner ->> '$.daemon' IS NULL) AS archived
             FROM pack_coding_pr_ledger
            WHERE (owner IS NOT NULL OR state = 'waiting_cross_review' OR author_is_bot = 0)
              AND (closed_at IS NULL OR adrift_since IS NOT NULL)`
        )
        .all() as (Omit<CodingSweepRow, 'owner' | 'caretaker' | 'closed'> & {
        owner: string | null;
        closed: number;
        archived: number;
      })[]
    )
      .filter((row) => codingRepoWatched(this.db, row.repo))
      .map(({ archived, closed, ...row }) => ({
        ...row,
        closed: !!closed,
        caretaker: planCodingPrCaretaker({
          todoClaim: claims.has(
            codingPrKey(codingPrUrl(process.env.GH_HOST ?? 'github.com', row)) ?? ''
          ),
          owner: row.owner ? { archived: archived === 1 } : null,
        }),
        mergeBy: new CodingPrLedgerRepository(this.db).policy(row.repo).mergeBy,
        limits: readCodingWaitLimits(this.db, row.repo),
        owner: row.owner ? (JSON.parse(row.owner) as WorkRef) : null,
        findings: ['changes_requested', 'failing'].includes(row.state)
          ? [
              ...codingCrossModelFindings(
                row.head,
                new CodingStageFactsRepository(this.db).read(
                  `https://${process.env.GH_HOST ?? 'github.com'}/${row.repo}/pull/${row.number}`
                )
              ),
              ...(() => {
                const threads = readCodingReviewThreads(
                  this.db,
                  `https://${process.env.GH_HOST ?? 'github.com'}/${row.repo}/pull/${row.number}`,
                  Date.now()
                );
                return threads?.headOid === row.head ? threads.unresolvedThreadUrls : [];
              })(),
            ]
          : [],
      }));
  }

  markLater(row: CodingSweepRow, nudges: number, now: number): Promise<void> {
    return gatewayFor(this.db).call(codingSweepWrites, 'mark', row, nudges, now);
  }

  reviewSentLater(key: string): Promise<boolean> {
    return gatewayFor(this.db).call(codingSweepReads, 'reviewSent', key);
  }

  markReviewLater(key: string): Promise<void> {
    return gatewayFor(this.db).call(codingSweepWrites, 'markReview', key);
  }

  reviewSent(key: string): boolean {
    return new JobQueueRepository(this.db).submissionReceipt(key, key) !== null;
  }

  markReview(key: string): void {
    const receipts = new JobQueueRepository(this.db);
    if (receipts.submissionReceipt(key, key) === null)
      receipts.recordSubmissionReceipt(key, key, {});
  }

  reminderStatesLater(episode: { kind: string; subject: string; neoSessionId: string }) {
    return gatewayFor(this.db).run(codingReminderStates, episode);
  }

  markAdriftLater({ repo, number }: CodingSweepRow, adriftSince: number | null) {
    return gatewayFor(this.db).run(codingMarkAdrift, { repo, number, adriftSince });
  }

  mark(row: CodingSweepRow, nudges: number, now: number): void {
    this.db
      .prepare(
        `UPDATE pack_coding_pr_ledger SET nudges = ?, told_at = ?
          WHERE repo = ? AND number = ? AND head = ? AND state = ? AND state_since = ?`
      )
      .run(nudges, now, row.repo, row.number, row.head, row.state, row.stateSince);
  }
}

export const codingPrUrl = (host: string, row: { repo: string; number: number }) =>
  `https://${host}/${row.repo}/pull/${row.number}`;

export async function sweepCodingPrs(
  repo: CodingPrSweepRepository,
  deps: Pick<CodingSweepDeps, 'host' | 'tell' | 'neoSessionId' | 'cards'> & {
    attend: CodingAttend;
  },
  now: number
): Promise<void> {
  for (const row of await repo.rowsAsync()) {
    await remindCodingPrAdrift(repo, deps, row, now);
    if (row.closed) continue;
    if (
      row.state === 'failing' &&
      row.owner &&
      row.caretaker.by !== 'neo' &&
      row.findings?.length &&
      now - row.readAt <= CODING_PR_FRESH_MS
    ) {
      const key = codingFailingReviewKey(row);
      const receipt = codingFailingReviewReceiptKey(key, row.owner);
      const told =
        !(await repo.reviewSentLater(receipt)) &&
        (await deps
          .tell(row.owner, key, codingFailingText(row), codingPrUrl(deps.host, row), row.findings)
          .catch(() => false)) === true;
      if (told) await repo.markReviewLater(receipt);
    }
    const nudge = planCodingPrNudge(row, now);
    if (!nudge) continue;
    const key = codingDeliveryKey(
      `neo-pr-sweep:${row.repo}#${row.number}:${row.head}:${row.state}${codingReviewKey(row.findings)}:${nudge.nudges}`
    );
    const once = row.state === 'waiting_human';
    if (once && (await repo.reviewSentLater(key))) continue;
    const told =
      nudge.kind === 'remind' &&
      (await deps
        .tell(
          row.owner!,
          key,
          codingPrNudgeText(row, now),
          codingPrUrl(deps.host, row),
          row.findings
        )
        .catch(() => false)) === true;
    if (nudge.kind === 'remind')
      log.warn(`PR sweep ${key} to ${owned(row.owner!)}: ${told ? 'told' : 'not told'}`);
    if (told) {
      await repo.markLater(row, nudge.nudges, now);
      continue;
    }
    const woken = await deps
      .attend(
        codingPrHeadEvent(
          'coding.pr_sweep',
          { url: codingPrUrl(deps.host, row), head: row.head },
          row.stateSince,
          codingPrEscalationText(row, codingPrUrl(deps.host, row))
        )
      )
      .catch(() => false);
    log.warn(
      `PR sweep ${key} escalated to Neo (${nudge.kind === 'remind' ? 'owner unreachable' : 'limit passed'}): ${woken ? 'woken' : 'not woken'}`
    );
    if (woken && once) await repo.markReviewLater(key);
    if (woken) await repo.markLater(row, nudge.nudges, now);
  }
}

export const codingSweepWrites = defineRepositoryOp(
  'coding.sweepWrites',
  'write',
  CodingPrSweepRepository,
  ['mark', 'markReview']
);

export const codingSweepReads = defineRepositoryOp(
  'coding.sweep.read',
  'read',
  CodingPrSweepRepository,
  ['rows', 'reviewSent'] as const
);
