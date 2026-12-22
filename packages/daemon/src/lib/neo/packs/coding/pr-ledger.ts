import { WorkRefSchema, type WorkRef } from '../../../drivers/types.ts';
import { CODING_DAEMON_MERGE_MAX_ATTEMPTS } from './daemon-merge-attempt.ts';
import { codingNoChecksNeedsHuman } from './daemon-merge-gates.ts';
import { codingHumanHandoffs } from './human-merge-notice.ts';
import { codingReviewOnHead } from './review.ts';
import { codingLedgerPollReads } from './ledger-poll-db.ts';
import { isRateLimitError } from '../../../session/rate-limit-detector.ts';
import { codingCanonicalRepo, codingRepoWatched, codingWatchedRepos } from './watched-repos.ts';
import { codingHumanSignoff } from './human-signoff.ts';
import {
  CodingStageFactsRepository,
  codingCrossModelFindings,
  codingCrossModelReviewed,
  codingHasAuthorLine,
  codingReviewerPolicy,
  type CodingStageFact,
  type CodingActor,
} from './stage-facts.ts';
import { parsePrUrl } from '../../../github/parse-pr-url.ts';
import { gatewayFor } from '../../../../storage/db-gateway/db-gateway.ts';
import { defineRepositoryOp } from '../../../../storage/db-gateway/db-op.ts';
import { CodingPollFactsRepository } from './poll-facts.ts';
import {
  codingPendingDiagnostics,
  CodingRepoHealthRepository,
  type RepoHealthCycle,
} from './health-state.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { CodingAncestryFactsRepository } from './ancestry-facts.ts';
import { CodingRefFactsRepository } from './ref-facts.ts';
import { CodingQueryFactsRepository } from './query-facts.ts';
import { CodingWorkFactsRepository } from './work-facts.ts';
import { CodingBranchFactsRepository } from './branch-facts.ts';
import { CodingMergeFactsRepository } from './merge-facts.ts';
import { CodingTurnPrRepository } from './turn-prs.ts';
import type { ReactiveDatabase } from '../../../../storage/reactive-database.ts';
import {
  type CodingTurnMentions,
  type CodingTurnOwner,
  planCodingTurnOwner,
  codingTurnsByPr,
  planCodingReportedProducer,
} from './turn-owner.ts';
import { getNeoPackPreference } from '../../preferences.ts';
import { codingMergeContextRepos } from './merge-context.ts';
import { z } from 'zod';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import { Logger } from '../../../logger.ts';
import type { LedgerQuota } from './ledger-quota.ts';
import { codingPrKey } from './pr-key.ts';
import type { CodingLedgerRead } from './pr-ledger-source.ts';
import { readCodingReviewThreads } from './connector-review-thread-reader.ts';
import { CodingPrMeasurementRepository } from './work-account-worker.ts';

export {
  codingLedgerArgs,
  readCodingLedgerRepo,
  type CodingLedgerRead,
} from './pr-ledger-source.ts';

export type CodingPrState =
  | 'draft'
  | 'waiting_review'
  | 'unreviewed'
  | 'waiting_ci'
  | 'waiting_human'
  | 'changes_requested'
  | 'failing'
  | 'dirty'
  | 'approved_pending'
  | 'approved_green'
  | 'waiting_cross_review'
  | 'merged'
  | 'closed';

const THREAD_STATE_PRECEDENCE: readonly CodingPrState[] = [
  'draft',
  'dirty',
  'failing',
  'closed',
  'merged',
  'waiting_cross_review',
];

export const CODING_LEDGER_MIN_RATE = 500;
export const CODING_LEDGER_KEEP_MS = 7 * 24 * 60 * 60_000;
export const CODING_LEDGER_WARN_SKIPS = 3;
export const CODING_LEDGER_SNAPSHOT_CLOSED_MS = 24 * 60 * 60_000;

const log = new Logger('NeoCodingLedger');
const STALE_READ = `(read_at < ? AND NOT (state = 'approved_pending' AND closed_at IS NULL))`;

export const Node = z.object({
  number: z.number().int(),
  title: z.string(),
  body: z.string().default(''),
  headRefName: z.string(),
  headRefOid: z.string(),
  state: z.enum(['OPEN', 'MERGED', 'CLOSED']),
  isDraft: z.boolean(),
  mergeable: z.string(),
  reviewDecision: z.string().nullable(),
  files: z
    .object({
      nodes: z.array(z.object({ path: z.string() })),
      pageInfo: z.object({ hasNextPage: z.boolean() }),
    })
    .nullish(),
  labels: z
    .object({
      nodes: z.array(z.object({ name: z.string() })),
      pageInfo: z.object({ hasNextPage: z.boolean() }),
    })
    .nullish(),
  reviews: z
    .object({
      nodes: z.array(
        z.object({
          state: z.string(),
          commit: z.object({ oid: z.string() }).nullable(),
          author: z.object({ login: z.string(), type: z.string().optional() }).nullish(),
        })
      ),
    })
    .default({ nodes: [] }),
  closedAt: z.string().nullable(),
  createdAt: z.string().nullable().default(null),
  updatedAt: z.string().nullable().default(null),
  author: z
    .object({ login: z.string(), __typename: z.string().optional() })
    .nullable()
    .default(null),
  comments: z
    .object({
      nodes: z.array(
        z.object({ author: z.object({ login: z.string() }).nullable(), createdAt: z.string() })
      ),
    })
    .default({ nodes: [] }),
  replies: z
    .object({
      nodes: z.array(
        z.object({
          author: z.object({ login: z.string() }).nullable(),
          submittedAt: z.string().nullable(),
        })
      ),
    })
    .default({ nodes: [] }),
  commits: z
    .object({
      nodes: z.array(
        z.object({
          commit: z.object({
            statusCheckRollup: z.object({ state: z.string() }).nullable(),
            checkSuites: z.object({ totalCount: z.number() }).optional(),
          }),
        })
      ),
    })
    .default({ nodes: [] }),
});
type Node = z.infer<typeof Node>;

const Response = z.object({
  data: z.object({
    rateLimit: z.object({ remaining: z.number().nullable() }),
    repository: z.object({
      nameWithOwner: z.string(),
      open: z.object({ pageInfo: z.object({ hasNextPage: z.boolean() }), nodes: z.array(Node) }),
      done: z.object({ nodes: z.array(Node) }),
    }),
  }),
  errors: z.array(z.unknown()).optional(),
});

export function codingPrReplyAt(pr: Node): number | null {
  const by = pr.author?.login;
  const times = [
    ...pr.comments.nodes.map((item) => ({ login: item.author?.login, at: item.createdAt })),
    ...pr.replies.nodes.map((item) => ({ login: item.author?.login, at: item.submittedAt })),
  ].flatMap((item) => (by && item.login === by && item.at ? [Date.parse(item.at)] : []));
  return times.length ? Math.max(...times) : null;
}

export interface CodingMergePolicy {
  provenance?: boolean;
  crossModelReview?: boolean;
  allowNoChecksMerge?: boolean;
  mergeBy?: 'owner' | 'daemon';
  mergePolicy?: 'review_bot' | 'ci_only' | 'human';
  reviewBot?: string;
  humanSignoff?: readonly string[];
}

export const codingReviewerProvenance = (policy: CodingMergePolicy, body: string) =>
  policy.provenance !== false || (policy.crossModelReview === true && codingHasAuthorLine(body));

export function codingPrState(
  pr: Node,
  repoHasCi = false,
  policy: CodingMergePolicy = {},
  stageFacts: readonly CodingStageFact[] = []
): CodingPrState {
  if (pr.state === 'MERGED') return 'merged';
  if (pr.state === 'CLOSED') return 'closed';
  if (pr.isDraft) return 'draft';
  if (codingCrossModelFindings(pr.headRefOid, stageFacts).length) return 'changes_requested';
  if (pr.mergeable === 'CONFLICTING') return 'dirty';
  const head = pr.commits.nodes[0]?.commit;
  const ci = head?.statusCheckRollup?.state ?? null;
  const noCi = ci === null && !repoHasCi && (head?.checkSuites?.totalCount ?? 0) === 0;
  if (ci === 'FAILURE' || ci === 'ERROR') return 'failing';
  const review =
    pr.reviews.nodes.filter((item) => item.commit?.oid === pr.headRefOid).at(-1)?.state ??
    pr.reviewDecision;
  if (review === 'CHANGES_REQUESTED') return 'changes_requested';
  if (!policy.mergePolicy) return 'waiting_human';
  const readyCi = noCi || ci === 'SUCCESS';
  const humanSignoff =
    codingHumanSignoff(
      policy.humanSignoff ?? [],
      pr.files && !pr.files.pageInfo.hasNextPage ? pr.files.nodes.map((file) => file.path) : null,
      pr.labels && !pr.labels.pageInfo.hasNextPage
        ? pr.labels.nodes.map((label) => label.name)
        : null
    ) !== false;
  if (policy.mergePolicy === 'human' || (policy.mergePolicy === 'review_bot' && !policy.reviewBot))
    return readyCi ? 'waiting_human' : 'waiting_ci';
  const green =
    policy.crossModelReview && !codingCrossModelReviewed(pr.body, pr.headRefOid, stageFacts)
      ? 'waiting_cross_review'
      : 'approved_green';
  if (policy.mergePolicy === 'review_bot') {
    const bot = codingReviewOnHead({
      head: pr.headRefOid,
      reviewBot: policy.reviewBot,
      reviews: pr.reviews.nodes,
    });
    if (bot?.state !== 'APPROVED') return 'waiting_review';
    if (humanSignoff) return 'waiting_human';
    return readyCi ? green : 'approved_pending';
  }
  return readyCi
    ? humanSignoff || (noCi && codingNoChecksNeedsHuman(policy, 0))
      ? 'waiting_human'
      : green
    : 'waiting_ci';
}

export type CodingPrTransition = CodingLedgerRow & { from: CodingPrState };

export type CodingLedgerRow = {
  repo: string;
  number: number;
  title: string;
  branch: string;
  head: string;
  state: CodingPrState;
  closedAt: number | null;
  ci?: string | null;
  replyAt?: number | null;
  createdAt?: number | null;
  updatedAt?: string | null;
  authorIsBot?: boolean;
  findings?: string[];
};

export function settleCodingLedgerRows(input: {
  rows: readonly CodingLedgerRow[];
  before: ReadonlyMap<number, CodingPrState>;
  failedThreads: readonly number[];
  handedOff: readonly { repo: string; number: number; head: string }[];
  needsHuman: (repo: string) => boolean;
}): CodingLedgerRow[] {
  return input.rows
    .map((row) => {
      const prior = input.before.get(row.number);
      return input.failedThreads.includes(row.number) &&
        prior &&
        !['closed', 'merged'].includes(prior) &&
        !THREAD_STATE_PRECEDENCE.includes(row.state)
        ? { ...row, state: prior }
        : row;
    })
    .map((row) =>
      ['approved_green', 'approved_pending', 'waiting_ci', 'waiting_human'].includes(row.state) &&
      input.needsHuman(row.repo) &&
      input.handedOff.some(
        (prior) => prior.repo === row.repo && prior.number === row.number && prior.head === row.head
      )
        ? { ...row, state: 'waiting_human' as const }
        : row
    );
}

export function planCodingTerminalEvents(input: {
  rows: readonly CodingLedgerRow[];
  before: ReadonlyMap<number, CodingPrState>;
  activatedAt: number;
}): { events: CodingPrTransition[]; transitions: CodingPrTransition[] } {
  const events: CodingPrTransition[] = [];
  const transitions: CodingPrTransition[] = [];
  for (const row of input.rows) {
    const from = input.before.get(row.number);
    if (from && from !== row.state) {
      events.push({ ...row, from });
      transitions.push({ ...row, from });
    } else if (
      !from &&
      ['merged', 'closed'].includes(row.state) &&
      row.closedAt !== null &&
      row.closedAt >= input.activatedAt
    )
      events.push({ ...row, from: row.state });
  }
  return { events, transitions };
}

export function planCodingLedgerRead(
  raw: unknown,
  now: number,
  readPolicy: (repo: string) => CodingMergePolicy = () => ({}),
  readStageFacts: (repo: string, number: number) => readonly CodingStageFact[] = () => [],
  readThreads: (
    repo: string,
    number: number
  ) => {
    headOid: string;
    unresolvedThreadUrls: string[];
  } | null = () => null
): { repo: string; rows: CodingLedgerRow[]; remaining: number | null } | null {
  const parsed = Response.safeParse(raw);
  if (!parsed.success || parsed.data.errors?.length) return null;
  const { open, done, nameWithOwner } = parsed.data.data.repository;
  if (open.pageInfo.hasNextPage) return null;
  const canonical = nameWithOwner.toLowerCase();
  const repoHasCi = open.nodes.some(
    (pr) =>
      !!pr.commits.nodes[0]?.commit.statusCheckRollup ||
      (pr.commits.nodes[0]?.commit.checkSuites?.totalCount ?? 0) > 0
  );
  const policy = readPolicy(canonical);
  const rows = [...open.nodes, ...done.nodes]
    .map((pr) => {
      const facts = policy.crossModelReview ? readStageFacts(canonical, pr.number) : [];
      const threads = readThreads(canonical, pr.number);
      const unresolved = threads?.headOid === pr.headRefOid ? threads.unresolvedThreadUrls : [];
      const findings = [...codingCrossModelFindings(pr.headRefOid, facts), ...unresolved];
      const state = codingPrState(pr, repoHasCi, policy, facts);
      return {
        repo: canonical,
        number: pr.number,
        title: pr.title,
        branch: pr.headRefName,
        head: pr.headRefOid,
        state:
          unresolved.length && !THREAD_STATE_PRECEDENCE.includes(state)
            ? ('changes_requested' as const)
            : state,
        ...(findings.length ? { findings } : {}),
        ci: pr.commits.nodes[0]?.commit.statusCheckRollup?.state ?? null,
        replyAt: codingPrReplyAt(pr),
        closedAt: pr.closedAt ? Date.parse(pr.closedAt) : null,
        createdAt: pr.createdAt ? Date.parse(pr.createdAt) : null,
        updatedAt: pr.updatedAt,
        authorIsBot: pr.author?.__typename !== 'User',
      };
    })
    .filter((row) => row.closedAt === null || now - row.closedAt < CODING_LEDGER_KEEP_MS);
  return { repo: canonical, rows, remaining: parsed.data.data.rateLimit.remaining };
}

export const codingLedgerPrUrl = (row: { repo: string; number: number }) =>
  `https://github.com/${row.repo.toLowerCase()}/pull/${row.number}`;

export const planCodingLedgerTurnOwner = (
  row: { repo: string; number: number; createdAt: number | null },
  { turns, todos }: CodingTurnMentions
) =>
  planCodingTurnOwner(
    { url: codingLedgerPrUrl(row), createdAt: row.createdAt ?? undefined },
    turns,
    todos
  );

export function planCodingRowOwner(
  row: { owner: string | null },
  named: string | undefined,
  placed: CodingTurnOwner
): string | null {
  if (named) return named;
  return placed.state === 'placed' ? JSON.stringify(placed.session) : row.owner;
}

type CodingLedgerSnapshotRow = {
  repo: string;
  number: number;
  title: string;
  state: CodingPrState;
  since: number;
  readAt: number;
  owner: string | null;
};

function codingLedgerSnapshotRow(
  row: CodingLedgerSnapshotRow,
  health?: ReturnType<CodingRepoHealthRepository['read']>
) {
  const owner = row.owner
    ? (JSON.parse(row.owner) as { adapter: string; id: string; daemon?: string })
    : null;
  return {
    pr: `${row.repo}#${row.number}`,
    title: row.title.slice(0, 80),
    state: row.state,
    ...(row.state === 'approved_pending' ? codingPendingDiagnostics(row.readAt, health) : {}),
    since: new Date(row.since).toISOString(),
    ownerAdapter: owner?.adapter ?? null,
    ownerId: owner?.id ?? null,
    ownerDaemon: owner?.daemon ?? null,
  };
}

type CodingOwnerFact = {
  url: string;
  named: string | undefined;
  placed: CodingTurnOwner;
  producer: WorkRef | null;
};

type CodingDaemonMergeAttempt = { url: string; head: string; actor: string; at: number };

const handoffHeads = (rows: readonly CodingLedgerRow[]) =>
  rows.map(({ repo, number, head }) => ({ repo, number, head }));

export class CodingPrLedgerRepository {
  readonly health: CodingRepoHealthRepository;
  readonly stageFacts: CodingStageFactsRepository;
  readonly pollFacts: CodingPollFactsRepository;
  readonly mergeFacts: CodingMergeFactsRepository;
  readonly ancestryFacts: CodingAncestryFactsRepository;
  readonly branchFacts: CodingBranchFactsRepository;
  readonly refFacts: CodingRefFactsRepository;
  readonly workFacts: CodingWorkFactsRepository;
  readonly queryFacts: CodingQueryFactsRepository;

  constructor(
    private readonly db: Database,
    private readonly changes?: Pick<ReactiveDatabase, 'notifyChange'>
  ) {
    this.health = new CodingRepoHealthRepository(db);
    this.stageFacts = new CodingStageFactsRepository(db);
    this.pollFacts = new CodingPollFactsRepository(db);
    this.mergeFacts = new CodingMergeFactsRepository(db);
    this.ancestryFacts = new CodingAncestryFactsRepository(db);
    this.branchFacts = new CodingBranchFactsRepository(db);
    this.refFacts = new CodingRefFactsRepository(db);
    this.workFacts = new CodingWorkFactsRepository(db);
    this.queryFacts = new CodingQueryFactsRepository(db);
  }

  write<K extends CodingLedgerWrite>(
    method: K,
    ...args: Parameters<CodingPrLedgerRepository[K]>
  ): Promise<ReturnType<CodingPrLedgerRepository[K]>> {
    return gatewayFor(this.db).run(codingLedgerWrites, { method, args }) as Promise<
      ReturnType<CodingPrLedgerRepository[K]>
    >;
  }

  daemonMerge(
    change:
      | { kind: 'list' }
      | { kind: 'merged_head'; url: string }
      | { kind: 'limits' }
      | { kind: 'failures'; url: string; head: string }
      | { kind: 'retry'; url: string; head: string; at: number }
      | ({ kind: 'failed' | 'uncertain'; error: string } & CodingDaemonMergeAttempt)
      | { kind: 'begin' | 'void'; url: string; head: string; actor: string; at: number }
      | { kind: 'finish'; url: string; head: string; commit: string; at: number }
      | { kind: 'notified'; url: string; head: string; at: number }
  ) {
    const target = 'head' in change ? [change.url, change.head] : [];
    const attempt = 'actor' in change ? [...target, change.actor, change.at] : [];
    const columns = `url, head, actor, started_at AS startedAt, merge_commit AS mergeCommit, merged_at AS mergedAt, notified_at AS notifiedAt, (SELECT error FROM pack_coding_daemon_merge_failures f WHERE f.url=pack_coding_daemon_merges.url AND f.head=pack_coding_daemon_merges.head AND f.started_at=pack_coding_daemon_merges.started_at) AS error`;
    const failureWindow =
      'confirmed_open=1 AND started_at>COALESCE((SELECT at FROM pack_coding_daemon_merge_retries n WHERE n.url=pack_coding_daemon_merge_failures.url AND n.head=pack_coding_daemon_merge_failures.head),-1)';
    const statement =
      change.kind === 'list' || change.kind === 'merged_head'
        ? {
            sql: `SELECT ${columns} FROM pack_coding_daemon_merges WHERE ${
              change.kind === 'list'
                ? 'notified_at IS NULL ORDER BY started_at'
                : 'url=? AND merge_commit IS NOT NULL ORDER BY merged_at DESC LIMIT 1'
            }`,
            args: change.kind === 'list' ? [] : [change.url.toLowerCase()],
          }
        : change.kind === 'retry'
          ? {
              sql: `INSERT INTO pack_coding_daemon_merge_retries(url,head,at) SELECT ?,?,MAX(?,COALESCE((SELECT MAX(started_at) FROM pack_coding_daemon_merge_failures WHERE url=? AND head=?),0)) WHERE (SELECT count(*) FROM pack_coding_daemon_merge_failures WHERE url=? AND head=? AND ${failureWindow})>=? ON CONFLICT(url,head) DO UPDATE SET at=excluded.at`,
              args: [...target, change.at, ...target, ...target, CODING_DAEMON_MERGE_MAX_ATTEMPTS],
            }
          : change.kind === 'void'
            ? {
                sql: 'DELETE FROM pack_coding_daemon_merges WHERE url=? AND head=? AND actor=? AND started_at=? AND merge_commit IS NULL',
                args: [change.url, change.head, change.actor, change.at],
              }
            : change.kind === 'begin'
              ? {
                  sql: `INSERT OR IGNORE INTO pack_coding_daemon_merges(url,head,actor,started_at) SELECT ?,?,?,MAX(?,COALESCE((SELECT MAX(started_at)+1 FROM pack_coding_daemon_merge_failures WHERE url=? AND head=?),?)) WHERE (SELECT count(*) FROM pack_coding_daemon_merge_failures WHERE url=? AND head=? AND ${failureWindow})<? RETURNING ${columns}`,
                  args: [
                    ...attempt,
                    ...target,
                    change.at,
                    ...target,
                    CODING_DAEMON_MERGE_MAX_ATTEMPTS,
                  ],
                }
              : change.kind === 'finish'
                ? {
                    sql: `UPDATE pack_coding_daemon_merges SET merge_commit=?, merged_at=? WHERE url=? AND head=? AND merge_commit IS NULL RETURNING ${columns}`,
                    args: [change.commit, change.at, change.url, change.head],
                  }
                : change.kind === 'failures' || change.kind === 'limits'
                  ? {
                      sql: `SELECT * FROM (SELECT url, head, actor, started_at AS startedAt, NULL AS mergeCommit, NULL AS mergedAt, NULL AS notifiedAt, error, count(*) OVER (PARTITION BY url,head) AS failures, row_number() OVER (PARTITION BY url,head ORDER BY started_at DESC) AS latest FROM pack_coding_daemon_merge_failures WHERE ${failureWindow} ${change.kind === 'failures' ? 'AND url=? AND head=?' : ''}) WHERE latest=1 ${change.kind === 'limits' ? 'AND failures>=?' : ''}`,
                      args:
                        change.kind === 'failures' ? target : [CODING_DAEMON_MERGE_MAX_ATTEMPTS],
                    }
                  : change.kind === 'failed' || change.kind === 'uncertain'
                    ? {
                        sql: 'INSERT INTO pack_coding_daemon_merge_failures(url,head,actor,started_at,error,confirmed_open) VALUES(?,?,?,?,?,?) ON CONFLICT(url,head,started_at) DO UPDATE SET confirmed_open=MAX(confirmed_open,excluded.confirmed_open),error=excluded.error',
                        args: [...attempt, change.error, Number(change.kind === 'failed')],
                      }
                    : {
                        sql: `UPDATE pack_coding_daemon_merges SET notified_at=? WHERE url=? AND head=? AND merge_commit IS NOT NULL AND notified_at IS NULL RETURNING ${columns}`,
                        args: [change.at, change.url, change.head],
                      };
    return this.db.prepare(statement.sql).all(...statement.args) as {
      url: string;
      head: string;
      actor: string;
      startedAt: number;
      mergeCommit: string | null;
      mergedAt: number | null;
      notifiedAt: number | null;
      failures?: number;
      error?: string | null;
    }[];
  }

  pollSnapshot(repos: readonly string[]) {
    const last = this.lastReads();
    return {
      order: repos
        .filter((repo) => this.watches(repo))
        .sort(
          (a, b) => (last.get(this.canonicalRepo(a)) ?? 0) - (last.get(this.canonicalRepo(b)) ?? 0)
        ),
    };
  }

  pollContext(repo: string) {
    return {
      watched: this.watches(repo),
      health: this.health.read(repo),
      policy: this.policy(repo),
    };
  }

  pollSnapshotCurrent(repos: readonly string[]) {
    return gatewayFor(this.db).call(codingLedgerPollReads, 'snapshot', repos);
  }

  pollContextCurrent(repo: string) {
    return gatewayFor(this.db).call(codingLedgerPollReads, 'context', repo);
  }

  observePoll(
    repo: string,
    raw: unknown,
    now: number,
    observedAt: number,
    seen: readonly string[],
    failedThreads: readonly number[] = []
  ) {
    if (!this.watches(repo))
      return { canonical: null, transitions: [] as CodingPrTransition[], warning: null };
    const before = this.health.read(repo);
    const planned = planCodingLedgerRead(
      raw,
      now,
      (canonical) => this.policy(canonical),
      (repo, number) =>
        this.stageFacts.read(
          `https://${process.env.GH_HOST ?? 'github.com'}/${repo}/pull/${number}`
        ),
      (repo, number) =>
        readCodingReviewThreads(
          this.db,
          `https://${process.env.GH_HOST ?? 'github.com'}/${repo}/pull/${number}`,
          now
        )
    );
    const cycle = planLedgerHealth(raw, planned !== null, now);
    if (planned) this.recordAlias(repo.toLowerCase(), planned.repo);
    const health = this.recordHealth(repo, cycle);
    if (planned && planned.repo !== repo.toLowerCase()) this.dropRepo(repo.toLowerCase());
    const transitions =
      planned && !seen.includes(planned.repo)
        ? this.replace(planned.repo, planned.rows, now, observedAt, failedThreads)
        : [];
    return {
      canonical: planned?.repo ?? null,
      transitions,
      warning:
        health.misses === CODING_LEDGER_WARN_SKIPS && before?.misses !== health.misses
          ? health.reason
          : null,
    };
  }

  read(method: 'lastReads'): Promise<ReturnType<CodingPrLedgerRepository['lastReads']>>;
  read(method: 'list' | 'openRows'): Promise<ReturnType<CodingPrLedgerRepository['list']>>;
  read(
    method: 'finishedWorktreeOwners'
  ): Promise<ReturnType<CodingPrLedgerRepository['finishedWorktreeOwners']>>;
  read(method: 'lastReads' | 'list' | 'openRows' | 'finishedWorktreeOwners') {
    return gatewayFor(this.db).call(codingLedgerReads, method);
  }

  mergedHead(url: string): string | null {
    return this.daemonMerge({ kind: 'merged_head', url })[0]?.head ?? null;
  }

  recordStage(fact: CodingStageFact, at = Date.now()): boolean {
    return this.db.transaction(() => this.recordStageOnce(fact, at))();
  }

  private recordStageOnce(fact: CodingStageFact, at: number): boolean {
    const recorded = this.stageFacts.record(fact);
    const pr = parsePrUrl(fact.url);
    if (recorded && fact.stage === 'review' && fact.verdict === 'fail' && pr)
      this.db.run(
        `UPDATE pack_coding_pr_ledger SET nudges = 0, state_since = ?, told_at = NULL,
           terminal_event_json = json_object('repo', repo, 'number', number, 'title', title,
             'branch', branch, 'head', head, 'state', state, 'closedAt', closed_at, 'ci', NULL,
             'replyAt', reply_at, 'createdAt', created_at, 'updatedAt', updated_at,
             'authorIsBot', json(CASE WHEN author_is_bot THEN 'true' ELSE 'false' END),
             'findings', json(?), 'from', state)
         WHERE repo = ? AND number = ? AND head = ? AND state = 'changes_requested' AND closed_at IS NULL`,
        at,
        JSON.stringify(codingCrossModelFindings(fact.head, this.stageFacts.read(fact.url))),
        `${pr.owner}/${pr.repo}`.toLowerCase(),
        Number(pr.number),
        fact.head
      );
    return recorded;
  }

  readHealthDelivery(repos: readonly string[], staleBefore: number) {
    return gatewayFor(this.db).call(codingLedgerReads, 'healthDelivery', repos, staleBefore);
  }

  healthDelivery(repos: readonly string[], staleBefore: number) {
    const pending = (repo: string) =>
      this.db
        .prepare(
          `SELECT number, head, read_at AS readAt FROM pack_coding_pr_ledger
            WHERE repo = ? AND state = 'approved_pending' AND closed_at IS NULL AND read_at <= ?
            ORDER BY number`
        )
        .all(repo, staleBefore) as { number: number; head: string; readAt: number }[];
    return [...new Set(repos.map((repo) => this.canonicalRepo(repo)))].flatMap((repo) => {
      const health = this.health.read(repo);
      return health
        ? [
            {
              repo,
              incident: health.incident,
              pending:
                health.reason === 'complete' || repo.startsWith('polling:') ? [] : pending(repo),
            },
          ]
        : [];
    });
  }

  readHealth(repo: string) {
    return this.health.read(repo);
  }

  recordHealth(repo: string, cycle: RepoHealthCycle) {
    return this.health.record(repo, cycle);
  }

  readStageFacts(url: string) {
    return this.stageFacts.read(url);
  }

  readPostedReview(url: string) {
    return this.stageFacts.postedMarker(url);
  }

  recordPostedReview(url: string, marker: string) {
    this.stageFacts.markPosted(url, marker);
  }

  readReviewCommentHold(host: string) {
    return this.stageFacts.commentHoldUntil(host);
  }

  recordReviewCommentHold(host: string, until: number) {
    this.stageFacts.holdComments(host, until);
  }

  reviewerProvenance(repo: string, body: string) {
    return codingReviewerProvenance(this.policy(repo), body);
  }

  policyCurrent(repo: string) {
    return gatewayFor(this.db).call(codingLedgerReads, 'policy', repo);
  }

  async reviewerPolicyCurrent(repo: string, body: string, reviewer: z.infer<typeof CodingActor>) {
    const policy = await this.policyCurrent(repo);
    const provenance = codingReviewerPolicy(codingReviewerProvenance(policy, body), body, reviewer);
    return { policy, provenance };
  }

  policyContextCurrent(text: string) {
    return gatewayFor(this.db).call(codingLedgerReads, 'policyContext', text);
  }

  policyContext(text: string, known: readonly string[] = []) {
    return codingMergeContextRepos(text, [...known, ...this.lastReads().keys()]).map((repo) => ({
      repo,
      policy: this.policy(repo),
    }));
  }

  holdForHuman(repo: string, number: number, head: string, at: number) {
    this.db.run(
      "UPDATE pack_coding_pr_ledger SET state='waiting_human', state_since=?, nudges=0, told_at=NULL, terminal_event_json=NULL WHERE repo=? AND number=? AND head=? AND state IN ('approved_green','approved_pending','waiting_ci') AND closed_at IS NULL",
      at,
      repo,
      number,
      head
    );
  }

  humanHandoffsCurrent(rows: readonly CodingLedgerRow[]) {
    return gatewayFor(this.db).call(codingLedgerReads, 'humanHandoffs', handoffHeads(rows));
  }

  humanHandoffs(rows: readonly Pick<CodingLedgerRow, 'repo' | 'number' | 'head'>[]) {
    return rows.length ? codingHumanHandoffs(this.db, this.ledgerRows(rows)) : [];
  }

  policy(repo: string): CodingMergePolicy {
    const preference = (key: string) => {
      const scope = this.db
        .prepare(`SELECT scope_key FROM neo_pack_preferences
        WHERE pack = 'coding' AND scope_kind = 'repo' AND scope_key = ? COLLATE NOCASE AND key = ?`)
        .get(repo, key) as { scope_key: string } | undefined;
      return getNeoPackPreference(
        this.db,
        'coding',
        { kind: 'repo', key: scope?.scope_key ?? repo },
        key
      );
    };
    const read = (key: string) => preference(key)?.value;
    const noChecks = preference('allowNoChecksMerge');
    return {
      allowNoChecksMerge: noChecks?.scope.kind === 'repo' && noChecks.value === true,
      mergeBy: (read('mergeBy') ?? 'owner') as CodingMergePolicy['mergeBy'],
      provenance: read('provenance') as boolean | undefined,
      crossModelReview: read('crossModelReview') as boolean | undefined,
      mergePolicy: read('mergePolicy') as CodingMergePolicy['mergePolicy'],
      reviewBot: read('reviewBot') as string | undefined,
      humanSignoff: read('humanSignoff') as string[] | undefined,
    };
  }

  replace(
    repo: string,
    rows: readonly CodingLedgerRow[],
    now: number,
    observedAt = now,
    failedThreads: readonly number[] = []
  ): CodingPrTransition[] {
    return this.db.transaction(() => {
      const before = new Map(
        (
          this.db
            .prepare('SELECT number, state FROM pack_coding_pr_ledger WHERE repo = ?')
            .all(repo) as { number: number; state: CodingPrState }[]
        ).map((row) => [row.number, row.state])
      );
      rows = settleCodingLedgerRows({
        rows,
        before,
        failedThreads,
        handedOff: this.humanHandoffs(handoffHeads(rows)),
        needsHuman: (target) => codingNoChecksNeedsHuman(this.policy(target), 0),
      });
      this.upsert(rows, now, observedAt);
      new CodingPrMeasurementRepository(this.db).recordObserved(rows);
      this.db
        .prepare(
          `DELETE FROM pack_coding_pr_ledger WHERE repo = ? AND closed_at IS NULL
           AND number NOT IN (SELECT value FROM json_each(?))`
        )
        .run(repo, JSON.stringify(rows.map((row) => row.number)));
      const activation = this.db
        .prepare('SELECT activated_at FROM pack_coding_pr_event_state WHERE id=1')
        .get() as { activated_at: number };
      const planned = planCodingTerminalEvents({
        rows,
        before,
        activatedAt: activation.activated_at,
      });
      for (const event of planned.events)
        this.db
          .prepare(
            'UPDATE pack_coding_pr_ledger SET terminal_event_json = ?, told_at = NULL WHERE repo = ? AND number = ?'
          )
          .run(JSON.stringify(event), event.repo, event.number);
      return planned.transitions;
    })();
  }

  acceptTerminalEvent(row: CodingPrTransition, owner: string, now: number): void {
    this.db
      .prepare(`UPDATE pack_coding_pr_ledger SET terminal_event_json = NULL, told_at = ?
      WHERE repo = ? AND number = ? AND head = ? AND state = ? AND owner = ? AND terminal_event_json = ?`)
      .run(now, row.repo, row.number, row.head, row.state, owner, JSON.stringify(row));
  }

  private upsert(rows: readonly CodingLedgerRow[], now: number, observedAt: number): void {
    const insert = this.db.prepare(
      `INSERT INTO pack_coding_pr_ledger
         (repo, number, title, branch, head, state, state_since, closed_at, read_at, reply_at, created_at, author_is_bot, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(repo, number) DO UPDATE SET
         title = excluded.title, branch = excluded.branch, closed_at = excluded.closed_at,
         read_at = excluded.read_at,
         nudges = CASE WHEN head = excluded.head AND state = excluded.state
             AND NOT (reply_at IS NOT NULL AND COALESCE(excluded.reply_at, 0) > reply_at)
           THEN nudges ELSE 0 END,
         state_since = CASE WHEN head <> excluded.head OR state <> excluded.state
             THEN excluded.read_at
           WHEN reply_at IS NOT NULL AND COALESCE(excluded.reply_at, 0) > reply_at
             THEN MAX(state_since, excluded.reply_at)
           ELSE state_since END,
         reply_at = COALESCE(excluded.reply_at, reply_at),
         created_at = excluded.created_at, author_is_bot = excluded.author_is_bot,
         updated_at = excluded.updated_at,
         terminal_event_json = CASE WHEN head = excluded.head AND state = excluded.state
           THEN terminal_event_json ELSE NULL END,
         head = excluded.head, state = excluded.state`
    );
    for (const row of rows) {
      this.stageFacts.observeHead(
        `https://${process.env.GH_HOST ?? 'github.com'}/${row.repo}/pull/${row.number}`,
        row.head,
        observedAt
      );
      insert.run(
        row.repo,
        row.number,
        row.title,
        row.branch,
        row.head,
        row.state,
        now,
        row.closedAt,
        now,
        row.replyAt ?? null,
        row.createdAt ?? null,
        row.authorIsBot === false ? 0 : 1,
        row.updatedAt ?? null
      );
    }
  }

  watchedRows<T extends { repo: string }>(rows: T[]): T[] {
    const repos = new Set(
      [...new Set(rows.map((row) => row.repo))].filter((repo) => this.watches(repo))
    );
    return rows.filter((row) => repos.has(row.repo));
  }

  ownerFacts(): CodingOwnerFact[] {
    const watched = this.watchedRows(this.ownedRows());
    const mentions = new CodingTurnPrRepository(this.db).mentions(
      watched.map(codingLedgerPrUrl),
      new Map(
        watched.flatMap((row) =>
          row.createdAt === null ? [] : [[codingLedgerPrUrl(row), row.createdAt]]
        )
      )
    );
    const byPr = codingTurnsByPr(mentions.turns);
    const named = new Map(
      (
        this.db
          .prepare(
            `SELECT urls.value AS url, s.ref FROM neo_todos t
               JOIN neo_todo_sessions s ON s.todo_id = t.id
               JOIN json_each(t.check_json -> '$.params.urls') urls
              WHERE s.ref IS NOT NULL AND t.state <> 'removed'
                AND (t.check_json -> '$.params.urls') IS NOT NULL
              ORDER BY t.state IN ('todo', 'doing'), COALESCE(t.started_at, 0), s.ref, s.todo_id`
          )
          .all() as { url: string; ref: string }[]
      ).flatMap((row) => {
        const key = codingPrKey(row.url);
        return key ? [[key, row.ref] as const] : [];
      })
    );
    return watched.map((row) => {
      const url = codingLedgerPrUrl(row);
      const shown = { turns: byPr.get(url) ?? [], todos: mentions.todos };
      return {
        url,
        named: named.get(url),
        placed: planCodingLedgerTurnOwner(row, shown),
        producer: planCodingReportedProducer(
          { url, createdAt: row.createdAt ?? undefined },
          shown.turns
        ),
      };
    });
  }

  readOwnerFacts(): Promise<CodingOwnerFact[]> {
    return gatewayFor(this.db).call(codingLedgerReads, 'ownerFacts');
  }

  private ownedRows() {
    return this.db
      .prepare(
        'SELECT repo, number, owner, state, created_at AS createdAt FROM pack_coding_pr_ledger'
      )
      .all() as {
      repo: string;
      number: number;
      owner: string | null;
      state: CodingPrState;
      createdAt: number | null;
    }[];
  }

  assignOwners(facts: readonly CodingOwnerFact[]): void {
    const read = new Map(facts.map((fact) => [fact.url, fact]));
    const rows = this.ownedRows().flatMap((row) => {
      const fact = read.get(codingLedgerPrUrl(row));
      return fact ? [{ ...row, fact }] : [];
    });
    const attached = new CodingTurnPrRepository(this.db, this.changes).attachUnclaimed(
      rows.flatMap(({ state, createdAt, fact: { url, producer } }) =>
        producer && state !== 'merged' && state !== 'closed' ? [{ url, createdAt, producer }] : []
      )
    );
    const update = this.db.prepare(
      'UPDATE pack_coding_pr_ledger SET owner = ? WHERE repo = ? AND number = ?'
    );
    for (const row of rows) {
      const joined = attached.get(row.fact.url);
      const owner = planCodingRowOwner(
        row,
        joined ? JSON.stringify(joined) : row.fact.named,
        row.fact.placed
      );
      if (owner !== row.owner) update.run(owner, row.repo, row.number);
    }
  }

  lastReads(): Map<string, number> {
    return new Map(
      (
        this.db
          .prepare(`SELECT repo, MAX(readAt) AS readAt FROM (
            SELECT repo, MAX(read_at) AS readAt FROM pack_coding_pr_ledger GROUP BY repo
            UNION ALL SELECT repo, json_extract(health_json, '$.attemptedAt') AS readAt
              FROM pack_coding_repo_health) GROUP BY repo HAVING readAt IS NOT NULL`)
          .all() as { repo: string; readAt: number }[]
      ).map((row) => [row.repo, row.readAt])
    );
  }

  canonicalRepo(repo: string): string {
    return codingCanonicalRepo(this.db, repo);
  }

  watches(repo: string): boolean {
    return codingRepoWatched(this.db, repo);
  }

  private readPrState(url: string) {
    const pr = parsePrUrl(url);
    if (!pr) return null;
    const repo = this.canonicalRepo(`${pr.owner}/${pr.repo}`);
    if (!this.watches(repo)) return null;
    return this.prRow(repo, Number(pr.number));
  }

  prRow(repo: string, number: number) {
    return this.db
      .prepare(
        `SELECT head, state, closed_at AS closedAt, state_since AS stateSince, updated_at AS updatedAt
           FROM pack_coding_pr_ledger WHERE repo = ? AND number = ?`
      )
      .get(repo, number) as {
      head: string;
      state: CodingPrState;
      closedAt: number | null;
      stateSince: number;
      updatedAt: number | null;
    } | null;
  }

  stateOf(url: string): CodingPrState | null {
    return this.readPrState(url)?.state ?? null;
  }

  mergedAt(url: string): number | null {
    const confirmed = this.daemonMerge({ kind: 'merged_head', url })[0]?.mergedAt;
    if (confirmed != null) return confirmed;
    const row = this.readPrState(url);
    return row?.state === 'merged' ? row.closedAt : null;
  }

  recordAlias(alias: string, canonical: string): void {
    this.db
      .prepare(
        `INSERT INTO pack_coding_repo_aliases (alias, canonical) VALUES (?, ?)
         ON CONFLICT(alias) DO UPDATE SET canonical = excluded.canonical`
      )
      .run(alias, canonical);
  }

  dropRepo(repo: string): void {
    this.db.prepare('DELETE FROM pack_coding_pr_ledger WHERE repo = ?').run(repo);
    for (const table of ['pack_coding_stage_facts', 'pack_coding_stage_heads'])
      this.db
        .prepare(`DELETE FROM ${table} WHERE substr(url, 1, length(?)) = ?`)
        .run(
          `https://${process.env.GH_HOST ?? 'github.com'}/${repo}/pull/`.toLowerCase(),
          `https://${process.env.GH_HOST ?? 'github.com'}/${repo}/pull/`.toLowerCase()
        );
  }

  snapshot(
    repos: readonly string[] | null,
    now: number,
    pinned: readonly { todoId: string; url: string; state: string | null }[] = []
  ): Record<string, string | number | null>[] {
    const select =
      'SELECT repo, number, title, state, state_since AS since, read_at AS readAt, owner FROM pack_coding_pr_ledger';
    const own = pinned.flatMap((claim) => {
      const match = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/i.exec(claim.url);
      if (!match) return [];
      const repo = match[1].toLowerCase();
      const row = this.db
        .prepare(
          `${select} WHERE number = ?2 AND (repo = ?1
            OR repo IN (SELECT canonical FROM pack_coding_repo_aliases WHERE alias = ?1))`
        )
        .get(repo, Number(match[2])) as CodingLedgerSnapshotRow | null;
      return [
        {
          todoId: claim.todoId,
          ...(row
            ? codingLedgerSnapshotRow(row, this.health.read(row.repo))
            : {
                pr: `${repo}#${match[2]}`,
                title: null,
                state: claim.state?.toLowerCase() ?? null,
                since: null,
                ownerAdapter: null,
                ownerId: null,
                ownerDaemon: null,
              }),
        },
      ];
    });
    const owned = new Set(own.map((row) => row.pr));
    const rows = this.db
      .prepare(
        `${select}
          WHERE (closed_at IS NULL OR closed_at > ?)
            AND (? IS NULL OR repo IN (SELECT value FROM json_each(?))
              OR repo IN (SELECT canonical FROM pack_coding_repo_aliases
                           WHERE alias IN (SELECT value FROM json_each(?))))
          ORDER BY state_since LIMIT 100`
      )
      .all(
        now - CODING_LEDGER_SNAPSHOT_CLOSED_MS,
        repos ? 1 : null,
        JSON.stringify(repos ?? []),
        JSON.stringify(repos ?? [])
      ) as CodingLedgerSnapshotRow[];
    return [
      ...own,
      ...rows
        .map((row) => codingLedgerSnapshotRow(row, this.health.read(row.repo)))
        .filter((row) => !owned.has(row.pr)),
    ].filter((row) => this.watches(row.pr.split('#')[0]));
  }

  prune(repos: readonly string[], now: number): void {
    this.db
      .prepare(
        codingWatchedRepos(this.db) === null
          ? `DELETE FROM pack_coding_pr_ledger WHERE closed_at < ? OR ${STALE_READ} OR repo NOT IN (SELECT value FROM json_each(?))`
          : `DELETE FROM pack_coding_pr_ledger WHERE (closed_at < ? OR ${STALE_READ}) AND repo IN (SELECT value FROM json_each(?))`
      )
      .run(now - CODING_LEDGER_KEEP_MS, now - CODING_LEDGER_KEEP_MS, JSON.stringify(repos));
    this.db
      .prepare('DELETE FROM pack_coding_stage_heads WHERE observed_at < ?')
      .run(now - CODING_LEDGER_KEEP_MS);
    this.db.exec(
      'DELETE FROM pack_coding_stage_facts WHERE url NOT IN (SELECT url FROM pack_coding_stage_heads)'
    );
  }

  finishedWorktreeOwners() {
    const rows = this.db
      .prepare(`SELECT DISTINCT terminal.owner FROM pack_coding_pr_ledger terminal
      WHERE terminal.state IN ('merged', 'closed') AND terminal.owner IS NOT NULL
        AND json_extract(terminal.owner, '$.daemon') IS NULL
        AND NOT EXISTS (SELECT 1 FROM pack_coding_pr_ledger live
          WHERE live.state NOT IN ('merged', 'closed')
            AND json_extract(live.owner, '$.adapter') = json_extract(terminal.owner, '$.adapter')
            AND json_extract(live.owner, '$.id') = json_extract(terminal.owner, '$.id')
            AND json_extract(live.owner, '$.daemon') IS NULL)`)
      .all() as { owner: string }[];
    return rows.map(({ owner }) => WorkRefSchema.parse(JSON.parse(owner)));
  }

  list() {
    return this.ledgerRows('all');
  }

  openRows() {
    return this.ledgerRows('open');
  }

  private ledgerRows(
    scope: 'all' | 'open' | readonly Pick<CodingLedgerRow, 'repo' | 'number' | 'head'>[]
  ) {
    const source =
      typeof scope === 'string'
        ? `pack_coding_pr_ledger ${scope === 'open' ? 'WHERE closed_at IS NULL' : ''}`
        : `json_each(?) candidate CROSS JOIN pack_coding_pr_ledger
         WHERE repo = candidate.value ->> '$.repo' AND number = candidate.value ->> '$.number'
           AND head = candidate.value ->> '$.head'`;
    const rows = this.db
      .prepare(
        `SELECT repo, number, title, branch, head, state, closed_at AS closedAt,
                state_since AS stateSince, read_at AS readAt, updated_at AS updatedAt
           FROM ${source}
          ORDER BY repo, number`
      )
      .all(...(typeof scope === 'string' ? [] : [JSON.stringify(scope)])) as (CodingLedgerRow & {
      stateSince: number;
      readAt: number;
    })[];
    return this.watchedRows(rows);
  }
}

const planLedgerHealth = (superpipe({})('coding-ledger-cycle-outcome') as PipelineAPI)
  .input(['raw', 'complete', 'now'])
  .pipe(
    (raw: unknown, complete: boolean, now: number) => {
      const value = raw as {
        error?: unknown;
        retryAt?: number;
        data?: unknown;
        quota?: LedgerQuota;
      } | null;
      const retryAt = value?.retryAt ?? value?.quota?.retryAt ?? NaN;
      return {
        at: now,
        outcome: complete
          ? 'complete'
          : value?.quota?.deferred
            ? 'cooldown'
            : value?.data
              ? 'partial'
              : 'failed',
        ...(!complete
          ? {
              error:
                value?.quota?.deferred ||
                (typeof value?.error === 'string' && isRateLimitError(value.error))
                  ? 'rate_limited'
                  : value?.data
                    ? 'partial'
                    : 'lookup_failed',
            }
          : {}),
        ...(Number.isSafeInteger(retryAt) && retryAt > now ? { retryAt } : {}),
        ...(value?.quota ? { quota: value.quota } : {}),
      };
    },
    ['raw', 'complete', 'now'],
    'observation'
  )
  .end('observation') as (raw: unknown, complete: boolean, now: number) => RepoHealthCycle;

export async function reconcileCodingPrLedger(
  ledger: CodingPrLedgerRepository,
  repos: readonly string[],
  read: CodingLedgerRead,
  now: number,
  refreshThreads?: (
    url: string,
    cwd: string,
    quota?: LedgerQuota
  ) => Promise<{ ok: boolean; data?: unknown; retryable?: boolean }>
): Promise<CodingPrTransition[]> {
  const seen = new Set<string>();
  const transitions: CodingPrTransition[] = [];
  const { order } = await ledger.pollSnapshotCurrent(repos);
  for (const repo of order) {
    const context = await ledger.pollContextCurrent(repo);
    if (!context.watched) continue;
    const observedAt = Date.now();
    const raw = await read(repo, context.health?.quota);
    const parsed = Response.safeParse(raw);
    const quota = context.health?.quota;
    let canRefresh =
      (parsed.success ? (parsed.data.data.rateLimit.remaining ?? CODING_LEDGER_MIN_RATE) : 0) >=
        CODING_LEDGER_MIN_RATE &&
      !(quota?.retryAt && quota.retryAt > observedAt) &&
      !(
        quota?.resource === 'graphql' &&
        quota.remaining !== null &&
        quota.remaining < CODING_LEDGER_MIN_RATE &&
        (!quota.resetAt || quota.resetAt > observedAt)
      );
    const failedThreads: number[] = [];
    if (refreshThreads && parsed.success && !parsed.data.errors?.length) {
      const canonical = parsed.data.data.repository.nameWithOwner.toLowerCase();
      for (const pr of parsed.data.data.repository.open.nodes) {
        const url = `https://${process.env.GH_HOST ?? 'github.com'}/${canonical}/pull/${pr.number}`;
        const page = await ledger.pollFacts.readCurrent(
          {
            credentialId: 'github-connector',
            url: url.toLowerCase(),
            accept: 'application/vnd.hyperneo.pr-review-threads+json',
            apiVersion: 'v1',
          },
          observedAt,
          10 * 60_000
        );
        if (
          page.page.status !== 'known' ||
          !z.object({ headOid: z.string() }).safeParse(page.page.value).success ||
          (page.page.value as { headOid?: string }).headOid !== pr.headRefOid
        ) {
          if (!canRefresh) {
            failedThreads.push(pr.number);
            continue;
          }
          const refreshed = await refreshThreads(url, '', quota);
          const current = refreshed.ok
            ? z.object({ headOid: z.string() }).safeParse(refreshed.data)
            : null;
          if (!current?.success || current.data.headOid !== pr.headRefOid) {
            failedThreads.push(pr.number);
            if (refreshed.retryable) canRefresh = false;
          }
        }
      }
    }
    const observation = await ledger.write(
      'observePoll',
      repo,
      raw,
      now,
      observedAt,
      [...seen],
      failedThreads
    );
    if (observation.warning)
      log.warn('PR ledger coverage missed three eligible cycles', {
        repo,
        reason: observation.warning,
      });
    transitions.push(...observation.transitions);
    if (observation.canonical) seen.add(observation.canonical);
  }
  await ledger.write('prune', [...repos, ...seen], now);
  await ledger.write('assignOwners', await ledger.readOwnerFacts());
  return transitions;
}

type CodingLedgerWrite =
  | 'holdForHuman'
  | 'daemonMerge'
  | 'acceptTerminalEvent'
  | 'recordHealth'
  | 'readHealth'
  | 'recordStage'
  | 'recordPostedReview'
  | 'recordReviewCommentHold'
  | 'recordAlias'
  | 'dropRepo'
  | 'replace'
  | 'prune'
  | 'assignOwners'
  | 'observePoll';

export const codingLedgerWrites = defineRepositoryOp<CodingPrLedgerRepository, CodingLedgerWrite>(
  'coding.ledgerWrites',
  'write',
  CodingPrLedgerRepository,
  [
    'holdForHuman',
    'daemonMerge',
    'acceptTerminalEvent',
    'recordHealth',
    'readHealth',
    'recordStage',
    'recordPostedReview',
    'recordReviewCommentHold',
    'recordAlias',
    'dropRepo',
    'replace',
    'prune',
    'assignOwners',
    'observePoll',
  ]
);

export const codingLedgerReads = defineRepositoryOp(
  'coding.ledger.read',
  'read',
  CodingPrLedgerRepository,
  [
    'lastReads',
    'ownerFacts',
    'list',
    'openRows',
    'finishedWorktreeOwners',
    'humanHandoffs',
    'readHealth',
    'healthDelivery',
    'policy',
    'policyContext',
    'readStageFacts',
    'readPostedReview',
    'readReviewCommentHold',
  ] as const,
  ['ownerFacts']
);
