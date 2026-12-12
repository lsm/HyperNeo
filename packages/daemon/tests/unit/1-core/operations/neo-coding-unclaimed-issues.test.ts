import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  planCodingUnclaimedIssues,
  readCodingNewIssues,
  type CodingIssueFacts,
} from '../../../../src/lib/neo/packs/coding/unclaimed-issues.ts';
import {
  codingIssueWatchReads,
  codingIssueWatchWrites,
} from '../../../../src/lib/neo/packs/coding/unclaimed-issues-db.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { bindGateway, DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const HOUR = 3_600_000;
const START = Date.UTC(2026, 11, 1);
const NOW = START + 48 * HOUR;
const REPO = 'acme/widgets';
const free = { open: true, assigned: false, prOpen: false };
const issue = (number: number, extra: Partial<CodingIssueFacts> = {}): CodingIssueFacts => ({
  number,
  title: `Issue ${number}`,
  body: 'It breaks.\n\nAgent: claude-opus-5-5 (effort: high) via Claude',
  createdAt: START + HOUR,
  labels: [],
  parent: null,
  ...free,
  ...extra,
});
const facts = (
  issues: CodingIssueFacts[],
  extra: Partial<Parameters<typeof planCodingUnclaimedIssues>[0]> = {}
) => ({ repo: REPO, issues, todos: [], startedAt: START, episodes: {}, now: NOW, ...extra });
const numbers = (result: ReturnType<typeof planCodingUnclaimedIssues>) =>
  result.listed.map(({ number }) => number);

describe('planCodingUnclaimedIssues', () => {
  it('counts a todo that names the repository by a former name as a claim', () => {
    const result = planCodingUnclaimedIssues(
      facts([issue(1), issue(2)], {
        aliases: ['acme/old-widgets'],
        todos: [{ repo: null, text: 'Fix acme/old-widgets#1' }],
      })
    );
    expect(numbers(result)).toEqual([2]);
  });

  it('lists only issues an agent filed, by an Agent line or the Claude Code attribution', () => {
    const result = planCodingUnclaimedIssues(
      facts([
        issue(1),
        issue(2, {
          body: 'Steps\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)',
        }),
        issue(3, { body: 'Filed by hand. The Agent: field is missing.' }),
        issue(4, { body: '' }),
      ])
    );
    expect(numbers(result)).toEqual([1, 2]);
  });

  it('lists only issues opened after the start and at least 4 hours ago', () => {
    const result = planCodingUnclaimedIssues(
      facts(
        [
          issue(1, { createdAt: START - 1 }),
          issue(2, { createdAt: START }),
          issue(3, { createdAt: NOW - 4 * HOUR }),
          issue(4, { createdAt: NOW - 4 * HOUR + 1 }),
        ],
        {}
      )
    );
    expect(numbers(result)).toEqual([2, 3]);
  });

  it('leaves out a closed issue and one with an assignee, an open closing pull request or the later label', () => {
    const result = planCodingUnclaimedIssues(
      facts([
        issue(1, { assigned: true }),
        issue(2, { prOpen: true }),
        issue(3, { labels: ['Later'] }),
        issue(4, { labels: ['bug'] }),
        issue(5, { open: false }),
      ])
    );
    expect(numbers(result)).toEqual([4]);
  });

  it('leaves out an issue that an open todo names', () => {
    const result = planCodingUnclaimedIssues(
      facts([issue(11), issue(12), issue(13), issue(14), issue(15), issue(16)], {
        todos: [
          { repo: null, text: 'Fix ACME/widgets#11 first' },
          { repo: null, text: '{"params":{"url":"https://github.com/acme/widgets/issues/12"}}' },
          { repo: 'github.com/acme/widgets', text: 'Build #13' },
          { repo: 'github.com/acme/other', text: 'Build #14' },
          { repo: 'github.com/acme/widgets', text: 'Build #150 and acme/widgets#160' },
          { repo: null, text: 'Fix my-acme/widgets#15 and github.com/acme/widgets/issues/16' },
          { repo: null, text: 'See https://notgithub.com/acme/widgets/issues/14' },
        ],
      })
    );
    expect(numbers(result)).toEqual([14, 15]);
  });

  it('lists only the epic when its sub-issues have nobody, and nothing once the epic is taken', () => {
    const epic = issue(20);
    const children = [21, 22].map((number) => issue(number, { parent: { number: 20, ...free } }));
    expect(numbers(planCodingUnclaimedIssues(facts([epic, ...children])))).toEqual([20]);
    const named = { todos: [{ repo: null, text: 'acme/widgets#20' }] };
    expect(numbers(planCodingUnclaimedIssues(facts([epic, ...children], named)))).toEqual([]);
    const assigned = children.map((child) => ({
      ...child,
      parent: { number: 20, ...free, assigned: true },
    }));
    expect(numbers(planCodingUnclaimedIssues(facts(assigned)))).toEqual([]);
    const closed = children.map((child) => ({
      ...child,
      parent: { number: 20, ...free, open: false },
    }));
    expect(numbers(planCodingUnclaimedIssues(facts(closed)))).toEqual([21, 22]);
  });

  it('keeps an episode while its issue stays listed, starts new ones now and drops taken ones', () => {
    const result = planCodingUnclaimedIssues(
      facts([issue(1), issue(2), issue(3, { assigned: true })], {
        episodes: { 1: START + 5 * HOUR, 3: START + 5 * HOUR },
      })
    );
    expect(result.listed).toEqual([
      { number: 1, title: 'Issue 1', since: START + 5 * HOUR },
      { number: 2, title: 'Issue 2', since: NOW },
    ]);
    expect(result.episodes).toEqual({ 1: START + 5 * HOUR, 2: NOW });
  });
});

describe('readCodingNewIssues', () => {
  const node = (number: number, extra: Record<string, unknown> = {}) => ({
    number,
    title: `Issue ${number}`,
    body: 'Agent: x',
    createdAt: '2026-12-01T02:00:00Z',
    state: 'OPEN',
    assignees: { totalCount: 0 },
    labels: { nodes: [{ name: 'later' }] },
    closedByPullRequestsReferences: { nodes: [{ state: 'MERGED' }, { state: 'OPEN' }] },
    parent: null,
    ...extra,
  });
  const page = (nodes: unknown[], endCursor: string | null, issueCount = nodes.length) => ({
    ok: true as const,
    data: {
      data: { search: { issueCount, pageInfo: { hasNextPage: !!endCursor, endCursor }, nodes } },
    },
  });

  it('reads every page of open issues created since the start, with their claims', async () => {
    const calls: string[][] = [];
    const pages = [
      page([node(1)], 'c1'),
      page(
        [
          node(2, {
            assignees: { totalCount: 1 },
            parent: {
              number: 1,
              state: 'CLOSED',
              assignees: { totalCount: 0 },
              closedByPullRequestsReferences: { nodes: [] },
            },
          }),
        ],
        null
      ),
    ];
    const result = await readCodingNewIssues(REPO, START, async (args, resource) => {
      expect(resource).toBe('graphql');
      calls.push(args);
      return pages[calls.length - 1];
    });
    expect(calls[0]).toContain(
      `q=repo:${REPO} is:issue is:open no:assignee -label:later sort:created-asc created:>=2026-12-01T00:00:00.000Z`
    );
    expect(calls[0].some((arg) => arg.startsWith('after='))).toBe(false);
    expect(calls[1]).toContain('after=c1');
    expect(result).toEqual({
      ok: true,
      issues: [
        {
          number: 1,
          title: 'Issue 1',
          body: 'Agent: x',
          createdAt: Date.UTC(2026, 11, 1, 2),
          labels: ['later'],
          parent: null,
          open: true,
          assigned: false,
          prOpen: true,
        },
        expect.objectContaining({
          number: 2,
          assigned: true,
          parent: { number: 1, open: false, assigned: false, prOpen: false },
        }),
      ],
    });
  });

  it('asks only for open closing pull requests and skips null search entries and connections', async () => {
    const calls: string[][] = [];
    const result = await readCodingNewIssues(REPO, START, async (args) => {
      calls.push(args);
      return page(
        [null, node(1, { labels: null, closedByPullRequestsReferences: { nodes: [null] } })],
        null
      );
    });
    expect(calls[0].join(' ')).not.toContain('includeClosedPrs');
    expect(result).toEqual({
      ok: true,
      issues: [expect.objectContaining({ number: 1, labels: [], prOpen: false })],
    });
  });

  it('reads past the search result limit from the last creation time it reached', async () => {
    const at = (hour: number) => `2026-12-01T0${hour}:00:00Z`;
    const queries: string[] = [];
    const result = await readCodingNewIssues(REPO, START, async (args) => {
      const q = args.find((arg) => arg.startsWith('q='))!;
      queries.push(q);
      return queries.length === 1
        ? page([node(1, { createdAt: at(1) }), node(2, { createdAt: at(2) })], null, 3)
        : page([node(2, { createdAt: at(2) }), node(3, { createdAt: at(3) })], null);
    });
    expect(queries).toEqual([
      `q=repo:${REPO} is:issue is:open no:assignee -label:later sort:created-asc created:>=2026-12-01T00:00:00.000Z`,
      `q=repo:${REPO} is:issue is:open no:assignee -label:later sort:created-asc created:>=2026-12-01T02:00:00.000Z`,
    ]);
    expect(result.ok && result.issues.map(({ number }) => number)).toEqual([1, 2, 3]);
  });

  it('fails when the search stops short and the creation time cannot move on', async () => {
    expect(
      await readCodingNewIssues(REPO, START, async () =>
        page([node(1, { createdAt: '2026-12-01T00:00:00Z' })], null, 2)
      )
    ).toEqual({ ok: false, error: 'incomplete search' });
  });

  it('fails the whole read when a page fails or has an unexpected shape', async () => {
    expect(
      await readCodingNewIssues(REPO, START, async () => ({ ok: false, error: 'rate limited' }))
    ).toEqual({ ok: false, error: 'rate limited' });
    let call = 0;
    expect(
      await readCodingNewIssues(REPO, START, async () =>
        call++ ? { ok: true, data: { data: {} } } : page([node(1)], 'c1')
      )
    ).toEqual({ ok: false, error: 'unexpected response' });
  });
});

describe('coding issue watch storage', () => {
  let db: Database;
  let gateway: DbGateway;

  beforeEach(() => {
    db = new Database(':memory:');
    createTables(db);
    runMigrations(db, () => {});
    createCodingPackTables(db);
    gateway = new DbGateway(':memory:', db);
    bindGateway(db, gateway);
  });

  afterEach(async () => {
    await gateway.close();
    db.close();
  });

  it('keeps one row per repository with its start, last read and episodes', async () => {
    const get = (repo: string) =>
      gateway.run(codingIssueWatchReads, { method: 'get', args: [repo] });
    const save = (watch: { startedAt: number; readAt: number | null; episodes: object }) =>
      gateway.run(codingIssueWatchWrites, { method: 'save', args: ['Acme/Widgets', watch] });
    expect(await get(REPO)).toBeNull();
    await save({ startedAt: START, readAt: null, episodes: {} });
    await save({ startedAt: START, readAt: NOW, episodes: { 7: NOW } });
    expect(await get('ACME/widgets')).toEqual({
      repo: 'acme/widgets',
      startedAt: START,
      readAt: NOW,
      episodes: { 7: NOW },
    });
    expect(await get('acme/other')).toBeNull();
  });

  it('reads the open todos with their repository and the text that can name an issue', async () => {
    db.prepare(
      `INSERT INTO sessions (id, title, created_at, last_active_at, status, config, metadata)
       VALUES ('neo-1', 'Neo', '2026-12-01', '2026-12-01', 'active', '{}', '{}')`
    ).run();
    for (const [id, status, repo] of [
      ['open', 'open', 'github.com/acme/widgets'],
      ['shut', 'done', null],
    ] as const)
      db.prepare(
        `INSERT INTO neo_matters (id, session_id, title, request, status, repo, created_at, updated_at)
         VALUES (?, 'neo-1', 'Matter', 'Request', ?, ?, 1, 1)`
      ).run(id, status, repo);
    for (const [id, matter, state, title] of [
      ['t1', 'open', 'doing', 'Build #7'],
      ['t2', 'open', 'done', 'Build #8'],
      ['t3', 'shut', 'todo', 'Build #9'],
    ] as const)
      db.prepare(
        `INSERT INTO neo_todos (id, matter_id, position, title, done_when, instruction, check_json, created_at, updated_at, state)
         VALUES (?, ?, 0, ?, 'Done', 'Read acme/widgets#10', '{"params":{"issue":"acme/widgets#11"}}', 1, 1, ?)`
      ).run(id, matter, title, state);
    expect(await gateway.run(codingIssueWatchReads, { method: 'openTodos', args: [] })).toEqual([
      {
        repo: 'github.com/acme/widgets',
        text: 'Build #7 Read acme/widgets#10 {"params":{"issue":"acme/widgets#11"}} ',
      },
    ]);
  });
});
