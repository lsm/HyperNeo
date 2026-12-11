import { z } from 'zod';
import { runCodingGh, type LedgerQuotaRun } from './ledger-quota.ts';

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
  startedAt: number;
  episodes: Readonly<Record<string, number>>;
  now: number;
}): { listed: CodingUnclaimedIssue[]; episodes: Record<string, number> } {
  const { repo, todos, startedAt, now } = facts;
  const taken = (issue: CodingIssueClaimFacts & { number: number }) =>
    issue.assigned ||
    issue.prOpen ||
    todos.some((todo) => codingTodoNamesIssue(todo, repo, issue.number));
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
    const q = `repo:${repo} is:issue is:open sort:created-asc created:>=${new Date(from).toISOString()}`;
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
