import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import type { ConnectorOutcome } from '../../../github/connectors/connector.ts';
import { runGhJson } from '../../../github/gh-lookup-helpers.ts';
import { parsePrUrl } from '../../../github/parse-pr-url.ts';
import { spawnInWorker, type SpawnFn } from '../../../runtime-spawn/index.ts';
import {
  isRateLimitError,
  RATE_LIMIT_MIN_BACKOFF_MS,
} from '../../../session/rate-limit-detector.ts';
import { codingConnectorPrTarget } from './connector-pr-reader.ts';
import { CodingPollFactsRepository } from './poll-facts.ts';

const Page = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        url: z.string().url(),
        headRefOid: z.string().regex(/^[a-f0-9]{40}$/i),
        reviewThreads: z.object({
          nodes: z.array(
            z.object({
              id: z.string().min(1),
              isResolved: z.boolean(),
              comments: z.object({ nodes: z.array(z.object({ url: z.string().url() })) }),
            })
          ),
          pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
        }),
      }),
    }),
  }),
  errors: z.array(z.unknown()).optional(),
});
type Target = Extract<
  Awaited<ReturnType<typeof codingConnectorPrTarget>>,
  { value: unknown }
>['value'];
type Fetched =
  | { kind: 'known'; value: { headOid: string; unresolvedThreadUrls: string[] } }
  | {
      kind: 'partial' | 'rate_limited' | 'failed';
      outcome: Extract<ConnectorOutcome, { ok: false }>;
    };
const ThreadFacts = z.object({ headOid: z.string(), unresolvedThreadUrls: z.array(z.string()) });

export function readCodingReviewThreads(db: Database, url: string, now: number) {
  const page = new CodingPollFactsRepository(db).read(
    {
      credentialId: 'github-connector',
      url: url.toLowerCase(),
      accept: 'application/vnd.hyperneo.pr-review-threads+json',
      apiVersion: 'v1',
    },
    now,
    Infinity
  ).page;
  const parsed = page.status === 'known' ? ThreadFacts.safeParse(page.value) : null;
  return parsed?.success ? parsed.data : null;
}
const partial = (): Fetched => ({
  kind: 'partial',
  outcome: { ok: false, error: 'GitHub review-thread facts unavailable: partial' },
});

async function fetchPages(url: string, cwd: string, spawn: SpawnFn): Promise<Fetched> {
  const meta = parsePrUrl(url)!;
  const seen = new Set<string>();
  const unresolvedThreadUrls: string[] = [];
  let cursor: string | null = null;
  let headOid: string | null = null;
  for (let page = 0; page < 50; page++) {
    const query = `query($owner:String!,$name:String!,$number:Int!${cursor ? ',$cursor:String!' : ''}){repository(owner:$owner,name:$name){pullRequest(number:$number){url headRefOid reviewThreads(first:100${cursor ? ',after:$cursor' : ''}){nodes{id isResolved comments(first:1){nodes{url}}} pageInfo{hasNextPage endCursor}}}}}`;
    const args = [
      'gh',
      'api',
      'graphql',
      '--hostname',
      meta.host,
      '-f',
      `owner=${meta.owner}`,
      '-f',
      `name=${meta.repo}`,
      '-F',
      `number=${meta.number}`,
      '-f',
      `query=${query}`,
    ];
    if (cursor) args.push('-f', `cursor=${cursor}`);
    const outcome = await runGhJson(args, cwd || '/tmp', spawn, {
      hostHint: meta.host,
      resourceHint: 'graphql',
    });
    if (!outcome.ok) return { kind: 'failed', outcome };
    const errors = z.object({ errors: z.array(z.unknown()) }).safeParse(outcome.data);
    if (errors.success && isRateLimitError(JSON.stringify(errors.data.errors)))
      return {
        kind: 'rate_limited',
        outcome: {
          ok: false,
          error: 'GitHub review-thread rate limit',
          retryable: true,
          retryAfterMs: RATE_LIMIT_MIN_BACKOFF_MS,
        },
      };
    const parsed = Page.safeParse(outcome.data);
    if (!parsed.success || parsed.data.errors?.length) return partial();
    const pr = parsed.data.data.repository.pullRequest;
    if (pr.url.toLowerCase() !== url || (headOid !== null && headOid !== pr.headRefOid))
      return partial();
    headOid = pr.headRefOid;
    for (const node of pr.reviewThreads.nodes)
      if (!node.isResolved) unresolvedThreadUrls.push(node.comments.nodes[0]?.url ?? node.id);
    const info = pr.reviewThreads.pageInfo;
    if (!info.hasNextPage) return { kind: 'known', value: { headOid, unresolvedThreadUrls } };
    if (!info.endCursor || seen.has(info.endCursor)) return partial();
    cursor = info.endCursor;
    seen.add(cursor);
  }
  return partial();
}

async function acquire(target: Target, cwd: string, spawn: SpawnFn, now: () => number) {
  const { facts, subject } = target;
  const before = await facts.readCurrent(subject, now(), Infinity);
  const response = await facts.acquire(subject, null, async () => {
    const fetched = await fetchPages(subject.url, cwd, spawn);
    const result: ConnectorOutcome =
      fetched.kind === 'known' ? { ok: true, data: fetched.value } : fetched.outcome;
    const observation =
      fetched.kind === 'known'
        ? { value: fetched.value, etag: null, next: null }
        : { reason: fetched.kind };
    const recorded = await facts.observeCurrent(
      subject,
      observation,
      now(),
      before.observationRevision
    );
    return Response.json({
      result: recorded.accepted
        ? result
        : { ok: false, error: 'GitHub review-thread observation superseded' },
      revision: before.observationRevision + 1,
    });
  });
  const acquired = (await response.json()) as { result: ConnectorOutcome; revision: number };
  const current = await facts.readCurrent(subject, now(), Infinity);
  return !acquired.result.ok
    ? acquired.result
    : current.observationRevision === acquired.revision && current.page.status === 'known'
      ? { ok: true as const, data: current.page.value }
      : { ok: false as const, error: 'GitHub review-thread observation superseded' };
}

export function createCodingReviewThreadReader(
  getDatabase: () => Database,
  spawn: SpawnFn = spawnInWorker,
  now = Date.now
) {
  return (
    superpipe({
      getDatabase,
      spawn,
      now,
      accept: 'application/vnd.hyperneo.pr-review-threads+json',
    })('coding-ledger-review-thread-read') as PipelineAPI
  )
    .input(['url', 'cwd'])
    .pipe(codingConnectorPrTarget, ['getDatabase', 'url', 'accept'], 'result:outcome')
    .pipe(acquire, ['outcome', 'cwd', 'spawn', 'now'], 'outcome')
    .endAsync('outcome') as (url: string, cwd: string) => Promise<ConnectorOutcome>;
}
