import { expect, test } from 'bun:test';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { createCodingPack } from '../../../../src/lib/neo/packs/coding/pack.ts';
import { CodingPrLedgerRepository } from '../../../../src/lib/neo/packs/coding/pr-ledger.ts';
import { CodingPrEventRepository } from '../../../../src/lib/neo/packs/coding/pr-events.ts';
import { CodingPrSweepRepository } from '../../../../src/lib/neo/packs/coding/pr-sweep.ts';
import { CodingTodoPrRepository } from '../../../../src/lib/neo/packs/coding/todo-prs.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import type { NeoTodoRepositoryDraft } from '../../../../src/lib/neo/pack-contract.ts';

const repo = 'synthetic/reviewed';
const url = `https://github.com/${repo}/pull/78`;
const identity = { model: 'gpt-6.1-sol', effort: 'high', harness: 'codex-desktop' };
const facts = `${repo} merge policy: review_bot; review bot: hyperneo-ai-test; human sign-off: docs/design/**; merge by: owner`;
const owner = { adapter: 'hyperneo', id: 'worker' };
const todo = (
  overrides: Partial<NeoTodo> & Pick<NeoTodoRepositoryDraft, 'target'> = {}
): NeoTodo & Pick<NeoTodoRepositoryDraft, 'target'> =>
  ({
    id: 'todo-1',
    askId: 'ask-1',
    title: 'Review and merge',
    doneWhen: `${url} merged`,
    instruction: 'Continue.',
    check: { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } },
    named: null,
    ...overrides,
  }) as NeoTodo & Pick<NeoTodoRepositoryDraft, 'target'>;

function fixture(saved = true) {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  createCodingPackTables(db, 0);
  const preference = (key: string, value: unknown, scope = repo) =>
    db
      .prepare(
        "INSERT OR REPLACE INTO neo_pack_preferences VALUES ('coding','repo',?,?,?,'human',1)"
      )
      .run(scope, key, JSON.stringify(value));
  if (saved) {
    preference('mergePolicy', 'review_bot');
    preference('reviewBot', 'hyperneo-ai-test');
    preference('humanSignoff', ['docs/design/**']);
  }
  const state = { ci: 'PENDING', accepted: true };
  const told: { key: string; text: string }[] = [];
  const woken: { key: string; text: string }[] = [];
  const pack = createCodingPack({
    database: () => db,
    readPrs: async () => [],
    projectRepos: () => [repo],
    prLedger: new CodingPrLedgerRepository(db),
    prEvents: new CodingPrEventRepository(db),
    prSweep: new CodingPrSweepRepository(db),
    todoPrs: new CodingTodoPrRepository(db),
    readLedgerRepo: async () => ({
      data: {
        rateLimit: { remaining: 4000 },
        repository: {
          nameWithOwner: repo,
          open: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                number: 78,
                title: 'Review and merge',
                author: { login: 'worker-author', __typename: 'User' },
                headRefName: 'change',
                headRefOid: 'a'.repeat(40),
                state: 'OPEN',
                isDraft: false,
                mergeable: 'MERGEABLE',
                reviewDecision: 'APPROVED',
                files: { nodes: [{ path: 'src/main.ts' }], pageInfo: { hasNextPage: false } },
                labels: { nodes: [], pageInfo: { hasNextPage: false } },
                reviews: {
                  nodes: [
                    {
                      state: 'APPROVED',
                      commit: { oid: 'a'.repeat(40) },
                      author: { login: 'hyperneo-ai-test', type: 'Bot' },
                    },
                  ],
                },
                createdAt: new Date(1).toISOString(),
                closedAt: null,
                commits: {
                  nodes: [{ commit: { statusCheckRollup: { state: state.ci } } }],
                },
              },
            ],
          },
          done: { nodes: [] },
        },
      },
    }),
    attend: async (event) => {
      woken.push({ key: event.kind, text: String(event.facts.text) });
      return true;
    },
    prSweepDeps: {
      tell: async (_ref, key, text) => {
        told.push({ key, text });
        return state.accepted;
      },
      wake: async (key, text) => {
        woken.push({ key, text });
        return true;
      },
      neoSessionId: () => 'neo',
    },
  });
  const own = () => {
    db.prepare('UPDATE pack_coding_pr_ledger SET owner = ?').run(JSON.stringify(owner));
    told.length = woken.length = 0;
  };
  const record = (check: NeoTodo['check'], recordedRepo: string | null = `github.com/${repo}`) => {
    const store = new NeoAskTodoRepository(db);
    if (!store.getMatter('ask-1'))
      store.openMatter({
        id: 'ask-1',
        projectId: null,
        sessionId: 'neo',
        originMessageId: null,
        title: 'Synthetic ask',
        sourcePlan: null,
        request: 'Synthetic ask',
        createdAt: 1,
      });
    return store.addTodo(
      'todo-1',
      'ask-1',
      {
        approvedAt: 1,
        dependsOn: [],
        title: 'Rows',
        doneWhen: 'PR merged',
        check,
        instruction: 'Continue.',
        named: null,
      },
      1,
      recordedRepo
    );
  };
  return { db, pack, preference, state, told, woken, own, record };
}

test('worker PR context includes saved reviewed merge facts and keeps observed provenance', () => {
  const f = fixture();
  try {
    const brief = f.pack.workerBrief!(`Continue ${url}.`, identity, todo());
    expect(brief).toContain(facts);
    expect(brief).toMatch(/^Worker delivery: /);
    expect(brief).toContain('Agent: gpt-6.1-sol (effort: high) via Codex');
    expect(brief).toContain(`Continue ${url}.`);
  } finally {
    f.db.close();
  }
});

test('empty pr_merged params use the recorded todo repo and never scan task prose', () => {
  const f = fixture();
  try {
    f.preference('mergePolicy', 'human', 'other/project');
    const recorded = f.record({ pack: 'coding', kind: 'pr_merged', params: {} });
    const brief = f.pack.workerBrief!(
      `Continue ${url}; also see other/project#1 and synthetic/reviewed-extra.`,
      identity,
      recorded
    );
    expect(brief.split(facts)).toHaveLength(2);
    expect(brief).not.toContain('other/project merge policy');
    const goal = f.pack.workGoal!(
      brief,
      { workId: recorded.id, goal: null, doneWhen: 'PR merged', checkKind: 'pr_merged' },
      recorded
    );
    expect(goal.split(facts)).toHaveLength(2);
    expect(goal).not.toContain('other/project merge policy');
  } finally {
    f.db.close();
  }
});

test('empty pr_merged params resolve start-place remotes or ask Neo before merging', () => {
  const f = fixture();
  try {
    const started = todo({
      check: { pack: 'coding', kind: 'pr_merged', params: {} },
      target: {
        verb: 'start',
        adapter: 'hyperneo',
        place: {
          machine: 'laptop',
          name: 'repo',
          folder: '/repo',
          remotes: ['git@github.com:synthetic/reviewed.git'],
        },
      },
    });
    expect(f.pack.workerBrief!('Continue.', identity, started)).toContain(facts);
    const unresolved = f.pack.workerBrief!(
      `Continue ${url}.`,
      identity,
      todo({ check: { pack: 'coding', kind: 'pr_merged', params: {} } })
    );
    expect(unresolved).not.toContain('merge policy:');
    expect(unresolved).toContain(
      'No repository resolved for this task; ask Neo for the merge gate before merging.'
    );
  } finally {
    f.db.close();
  }
});

test('PR goals carry facts when a short follow-up does not name the repository', () => {
  const f = fixture();
  try {
    const approved = todo({
      check: { pack: 'coding', kind: 'pr_approved', params: { url } },
    });
    const brief = f.pack.workerBrief!('Continue.', identity, approved);
    const goal = f.pack.workGoal!(
      brief,
      { workId: 'todo-1', goal: null, doneWhen: `${url} approved`, checkKind: 'pr_approved' },
      approved
    );
    expect(goal).toContain(facts);
    const named = f.pack.workGoal!(
      f.pack.workerBrief!(`Continue ${url}.`, identity, approved),
      { workId: 'todo-1', goal: null, doneWhen: `${url} approved`, checkKind: 'pr_approved' },
      approved
    );
    expect(named.split(facts)).toHaveLength(2);
  } finally {
    f.db.close();
  }
});

test('missing settings are explicit and reading context never saves defaults', () => {
  const f = fixture(false);
  try {
    const before = f.db.prepare('SELECT * FROM neo_pack_preferences').all();
    const brief = f.pack.workerBrief!(`Continue ${url}.`, identity, todo());
    expect(brief).toContain('merge policy: not configured; review bot: not configured');
    expect(brief).toContain('human sign-off: none; merge by: owner');
    expect(f.db.prepare('SELECT * FROM neo_pack_preferences').all()).toEqual(before);
  } finally {
    f.db.close();
  }
});

test('owned PR events and retried deliveries include the current saved facts', async () => {
  const f = fixture();
  try {
    await f.pack.sweep!(100);
    f.own();
    f.state.ci = 'FAILURE';
    f.state.accepted = false;
    await f.pack.sweep!(200);
    expect(f.told[0].text).toContain(facts);
    f.preference('mergeBy', 'daemon');
    f.state.accepted = true;
    await f.pack.sweep!(300);
    expect(f.told[1].key).toBe(f.told[0].key);
    expect(f.told[1].text).toContain('merge by: daemon');
    const brief = f.pack.workerBrief!(`Continue ${url}.`, identity, todo());
    expect(brief).toContain('merge by: daemon');
  } finally {
    f.db.close();
  }
});

test('failing CI escalation carries the saved merge facts', async () => {
  const f = fixture();
  try {
    f.state.ci = 'FAILURE';
    await f.pack.sweep!(100);
    f.own();
    for (const minutes of [20, 40, 60]) await f.pack.sweep!(100 + minutes * 60_000);
    expect(f.woken).toHaveLength(1);
    expect(f.woken[0].text).toContain(facts);
    expect(f.woken.some((message) => message.text.includes('has made no progress'))).toBe(true);
  } finally {
    f.db.close();
  }
});

test('adrift pull request reminders give Neo the repository merge facts', async () => {
  const f = fixture();
  try {
    await f.pack.sweep!(100);
    await f.pack.sweep!(100 + 46 * 60_000);
    const notice = f.woken.find((message) => message.key === 'coding.pr_adrift');
    expect(notice?.text).toContain(facts);
  } finally {
    f.db.close();
  }
});
