import superpipe, { type PipelineAPI } from 'superpipe';
import { z } from 'zod';
import { gatewayFor } from '../../../../storage/db-gateway/db-gateway.ts';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import type { CodingAttend } from './attention.ts';
import { runCodingGh, type LedgerQuotaRun } from './ledger-quota.ts';
import { type CodingReminderState, planCodingReminder } from './pr-reminder.ts';
import { codingReminderStates } from './pr-reminder-worker.ts';
import { Logger } from '../../../logger.ts';
import { codingIssueCard, planCodingIssueCard } from './issue-card.ts';
import {
  type CodingIssueWatch,
  codingIssueWatchReads,
  codingIssueWatchWrites,
} from './unclaimed-issues-db.ts';

export type CodingIssueClaimFacts = { open: boolean; assigned: boolean; prOpen: boolean };
export type CodingIssueFacts = CodingIssueClaimFacts & {
  number: number;
  title: string;
  body: string;
  createdAt: number;
  labels: readonly string[];
  parent: (CodingIssueClaimFacts & { number: number }) | null;
};
export type CodingIssueTodo = { repo: string | null; text: string };
export type CodingUnclaimedIssue = { number: number; title: string; since: number };

const HOUR = 3_600_000;
const log = new Logger('NeoCodingIssues');
export const CODING_ISSUE_SETTLE_MS = 4 * HOUR;

const repoKey = (repo: string | null) =>
  (repo ?? '')
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^github\.com\//, '')
    .replace(/\.git$/, '');
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function codingTodoNamesIssue(todo: CodingIssueTodo, repo: string, number: number) {
  const key = escape(repoKey(repo));
  const full = new RegExp(
    `(?:(?<![\\w./-])${key}#|(?<![\\w.-])github\\.com/${key}/issues/)${number}(?!\\d)`,
    'i'
  );
  if (full.test(todo.text)) return true;
  return (
    repoKey(todo.repo) === repoKey(repo) &&
    new RegExp(`(?<![\\w/])#${number}(?!\\d)`).test(todo.text)
  );
}

export function planCodingUnclaimedIssues(facts: {
  repo: string;
  issues: readonly CodingIssueFacts[];
  todos: readonly CodingIssueTodo[];
  aliases?: readonly string[];
  startedAt: number;
  episodes: Readonly<Record<string, number>>;
  now: number;
}): { listed: CodingUnclaimedIssue[]; episodes: Record<string, number> } {
  const { repo, todos, startedAt, now } = facts;
  const names = [repo, ...(facts.aliases ?? [])];
  const taken = (issue: CodingIssueClaimFacts & { number: number }) =>
    issue.assigned ||
    issue.prOpen ||
    todos.some((todo) => names.some((name) => codingTodoNamesIssue(todo, name, issue.number)));
  const listed = facts.issues
    .filter(
      (issue) =>
        /^Agent:\s*\S/m.test(issue.body) || /Generated with \[?Claude Code/.test(issue.body)
    )
    .filter(
      (issue) => issue.createdAt >= startedAt && issue.createdAt <= now - CODING_ISSUE_SETTLE_MS
    )
    .filter((issue) => issue.open && !(issue.parent?.open ?? false) && !taken(issue))
    .filter((issue) => !issue.labels.some((label) => label.toLowerCase() === 'later'))
    .map(({ number, title }) => ({ number, title, since: facts.episodes[number] ?? now }));
  return {
    listed,
    episodes: Object.fromEntries(listed.map(({ number, since }) => [number, since])),
  };
}

const Claim = {
  state: z.string(),
  assignees: z.object({ totalCount: z.number() }),
  closedByPullRequestsReferences: z
    .object({ nodes: z.array(z.object({ state: z.string() }).nullable()) })
    .nullish(),
};
const Page = z.object({
  data: z.object({
    search: z.object({
      issueCount: z.number().int(),
      pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
      nodes: z.array(
        z
          .object({
            number: z.number().int(),
            title: z.string(),
            body: z.string(),
            createdAt: z.string(),
            labels: z
              .object({ nodes: z.array(z.object({ name: z.string() }).nullable()) })
              .nullish(),
            parent: z.object({ number: z.number().int(), ...Claim }).nullable(),
            ...Claim,
          })
          .nullable()
      ),
    }),
  }),
});
const CLAIM = `state assignees{totalCount}
  closedByPullRequestsReferences(first:20){nodes{state}}`;
const QUERY = `query($q:String!,$after:String){search(type:ISSUE,query:$q,first:100,after:$after){
  issueCount pageInfo{hasNextPage endCursor}
  nodes{... on Issue{number title body createdAt labels(first:50){nodes{name}} ${CLAIM}
    parent{number ${CLAIM}}}}}}`;

const claim = (issue: z.infer<z.ZodObject<typeof Claim>>): CodingIssueClaimFacts => ({
  open: issue.state === 'OPEN',
  assigned: issue.assignees.totalCount > 0,
  prOpen: (issue.closedByPullRequestsReferences?.nodes ?? []).some((pr) => pr?.state === 'OPEN'),
});

export async function readCodingNewIssues(
  repo: string,
  since: number,
  run: LedgerQuotaRun = runCodingGh
): Promise<{ ok: true; issues: CodingIssueFacts[] } | { ok: false; error: string }> {
  const issues = new Map<number, CodingIssueFacts>();
  let from = since;
  let seen = 0;
  let last = since;
  for (let after: string | null = null; ; ) {
    const q = `repo:${repo} is:issue is:open no:assignee -label:later sort:created-asc created:>=${new Date(from).toISOString()}`;
    const args = ['gh', 'api', 'graphql', '-f', `query=${QUERY}`, '-f', `q=${q}`];
    const result = await run(after ? [...args, '-f', `after=${after}`] : args, 'graphql');
    if (!result.ok) return { ok: false, error: result.error };
    const page = Page.safeParse(result.data);
    if (!page.success) return { ok: false, error: 'unexpected response' };
    const { issueCount, nodes, pageInfo } = page.data.data.search;
    seen += nodes.length;
    for (const issue of nodes) {
      if (!issue) continue;
      const createdAt = Date.parse(issue.createdAt);
      last = Math.max(last, createdAt);
      issues.set(issue.number, {
        number: issue.number,
        title: issue.title,
        body: issue.body,
        createdAt,
        labels: (issue.labels?.nodes ?? []).flatMap((label) => (label ? [label.name] : [])),
        parent: issue.parent ? { number: issue.parent.number, ...claim(issue.parent) } : null,
        ...claim(issue),
      });
    }
    after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
    if (after) continue;
    if (seen >= issueCount) return { ok: true, issues: [...issues.values()] };
    if (last <= from) return { ok: false, error: 'incomplete search' };
    from = last;
    seen = 0;
  }
}

export const CODING_ISSUE_READ_MS = 4 * HOUR;
export const CODING_ISSUE_REMINDER_GAPS = [8 * HOUR, 16 * HOUR] as const;

type CodingIssueSweepDeps = {
  db: Database;
  host: string;
  attend: CodingAttend;
  neoSessionId: string | null;
  run: LedgerQuotaRun;
};
type CodingIssueReminder = { number: number; subject: string; since: number; got: number };
type CodingIssueEpisode = { number: number; subject: string; since: number };

const codingIssueSubject = (repo: string, number: number, since: number) =>
  `${repo}#${number}@${since}`;

type SweepWatch = { canonical: string; watch: (CodingIssueWatch & { repo: string }) | null };

async function refreshCodingIssueWatch(
  deps: CodingIssueSweepDeps,
  { canonical: repo, watch: prior }: SweepWatch,
  now: number
): Promise<CodingIssueWatch & { repo: string }> {
  const gateway = gatewayFor(deps.db);
  const watch = prior ?? {
    repo,
    startedAt: now,
    readAt: null,
    episodes: {},
  };
  if (watch.readAt !== null && now - watch.readAt < CODING_ISSUE_READ_MS) return watch;
  const read = await readCodingNewIssues(repo, watch.startedAt, deps.run);
  if (!read.ok)
    log.warn(`Unclaimed issues of ${repo} not read; the next sweep retries`, read.error);
  const next = read.ok
    ? {
        repo: watch.repo,
        startedAt: watch.startedAt,
        readAt: now,
        episodes: planCodingUnclaimedIssues({
          repo,
          issues: read.issues,
          todos: await gateway.call(codingIssueWatchReads, 'openTodos'),
          aliases: await gateway.call(codingIssueWatchReads, 'aliases', repo),
          startedAt: watch.startedAt,
          episodes: watch.episodes,
          now,
        }).episodes,
      }
    : watch;
  const retired = Object.entries(watch.episodes)
    .filter(([number]) => !(number in next.episodes))
    .map(([number, since]) => codingIssueSubject(watch.repo, Number(number), since));
  await gateway.call(codingIssueWatchWrites, 'save', watch.repo, next, retired);
  return next;
}

async function readCodingIssueReminders(
  deps: CodingIssueSweepDeps,
  watch: CodingIssueWatch & { repo: string }
) {
  const { neoSessionId } = deps;
  if (!neoSessionId) return [];
  return Promise.all(
    Object.entries(watch.episodes).map(async ([number, since]) => {
      const subject = codingIssueSubject(watch.repo, Number(number), since);
      const states = await gatewayFor(deps.db).run(codingReminderStates, {
        kind: 'coding.issue_unclaimed',
        subject,
        neoSessionId,
      });
      return { episode: { number: Number(number), subject, since }, states };
    })
  );
}

async function settleCodingIssueCard(
  deps: CodingIssueSweepDeps,
  watch: CodingIssueWatch & { repo: string },
  now: number
): Promise<CodingIssueWatch & { repo: string; blocked: boolean }> {
  const gateway = gatewayFor(deps.db);
  const card = await gateway.call(codingIssueWatchReads, 'latestCard', watch.repo);
  const { episodes, retire, blocked } = planCodingIssueCard(card, watch.episodes, now);
  if (retire && card) await gateway.call(codingIssueWatchWrites, 'retireCard', card.id, now);
  const restarted = Object.entries(watch.episodes)
    .filter(([number, since]) => episodes[number] !== since)
    .map(([number, since]) => codingIssueSubject(watch.repo, Number(number), since));
  const next = { ...watch, episodes };
  if (restarted.length)
    await gateway.call(codingIssueWatchWrites, 'save', watch.repo, next, restarted);
  return { ...next, blocked };
}

async function openCodingIssueCard(
  deps: CodingIssueSweepDeps,
  watch: CodingIssueWatch & { repo: string; blocked: boolean },
  canonical: string,
  episodes: readonly { episode: CodingIssueEpisode; states: readonly CodingReminderState[] }[],
  now: number
): Promise<boolean> {
  if (watch.blocked || !deps.neoSessionId) return false;
  const due = episodes
    .filter(
      ({ states }) => planCodingReminder(states, CODING_ISSUE_REMINDER_GAPS, now).send === 'card'
    )
    .map(({ episode }) => episode);
  const card = codingIssueCard(deps.host, canonical, watch.repo, due);
  if (!card) return false;
  return gatewayFor(deps.db).call(
    codingIssueWatchWrites,
    'openCard',
    watch.repo,
    card.id,
    deps.neoSessionId,
    card.draft,
    now
  );
}

export function planCodingIssueReminders(
  episodes: readonly { episode: CodingIssueEpisode; states: readonly CodingReminderState[] }[],
  now: number
): (CodingIssueReminder & { identityText: string })[] {
  return episodes.flatMap(({ episode, states }) => {
    const plan = planCodingReminder(states, CODING_ISSUE_REMINDER_GAPS, now);
    if (plan.send !== 'reminder') return [];
    const got = states.filter(({ state }) => state === 'got').length;
    return [{ ...episode, got, identityText: plan.identityText }];
  });
}

async function tellCodingIssueReminders(
  deps: CodingIssueSweepDeps,
  repo: string,
  reminders: readonly (CodingIssueReminder & { identityText: string })[]
): Promise<number> {
  let told = 0;
  for (const { number, subject, since, got, identityText } of reminders)
    if (
      await deps
        .attend({
          kind: 'coding.issue_unclaimed',
          subject: { type: 'issue', id: subject },
          since,
          identityText,
          facts: {
            text: `Issue unclaimed: https://${deps.host}/${repo}/issues/${number} was filed by an agent, and no todo, pull request or assignee has it (listed since ${new Date(since).toISOString()}; reminder ${got + 1}). Add a todo for it, close it, or label it later.`,
          },
        })
        .catch(() => false)
    )
      told += 1;
  return told;
}

export const sweepCodingUnclaimedIssues = (deps: CodingIssueSweepDeps) =>
  (superpipe({ deps })('coding.unclaimed-issues') as PipelineAPI)
    .input(['repo', 'now'])
    .pipe(
      ({ db }: CodingIssueSweepDeps, repo: string) =>
        gatewayFor(db).call(codingIssueWatchReads, 'forSweep', repo),
      ['deps', 'repo'],
      'snapshot'
    )
    .pipe(({ canonical }: SweepWatch) => canonical, 'snapshot', 'canonical')
    .pipe(refreshCodingIssueWatch, ['deps', 'snapshot', 'now'], 'fresh')
    .pipe(settleCodingIssueCard, ['deps', 'fresh', 'now'], 'watch')
    .pipe(readCodingIssueReminders, ['deps', 'watch'], 'episodes')
    .pipe(openCodingIssueCard, ['deps', 'watch', 'canonical', 'episodes', 'now'], 'carded')
    .pipe(planCodingIssueReminders, ['episodes', 'now'], 'reminders')
    .pipe(tellCodingIssueReminders, ['deps', 'canonical', 'reminders'], 'told')
    .endAsync('told') as (repo: string, now: number) => Promise<number>;
