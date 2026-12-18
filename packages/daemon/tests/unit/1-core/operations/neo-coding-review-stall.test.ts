import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { SessionExternalEventStore } from '../../../../src/lib/external-events/session-external-event-store.ts';
import { NEO_ATTENTION_KINDS } from '../../../../src/lib/neo/attention/decide.ts';
import {
  createNeoAttention,
  neoAttentionDelivery,
} from '../../../../src/lib/neo/attention/tell.ts';
import { openHumanCard } from '../../../../src/lib/neo/human-card.ts';
import type { NeoPack } from '../../../../src/lib/neo/pack-contract.ts';
import {
  CODING_ATTENTION_KINDS,
  scanCodingIdleOpenPrs,
} from '../../../../src/lib/neo/packs/coding/attention.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import {
  CodingTodoPrRepository,
  createCodingTodoPack,
} from '../../../../src/lib/neo/packs/coding/todo-prs.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createNeoStepSweep } from '../../helpers/neo-service.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 11, 4, 3, 30);
const ROOT = 'neo:root';
const URL = 'https://github.com/acme/app/pull/7';
const HEAD = `c467466${'0'.repeat(33)}`;
const ref = { adapter: 'hyperneo', id: 'worker-1' };
const FAILURE = '⚠️ review-bot could not complete this review: timeout. (run 41)';

describe('a pull request its todo waits on', () => {
  let db: Database;
  let store: NeoAskTodoRepository;
  let sessions: NeoTodoSessionRepository;
  let sweep: ReturnType<typeof createNeoStepSweep>;
  let comments = 0;

  const rounds = () =>
    (
      db.prepare("SELECT payload FROM job_queue WHERE queue = 'mailbox' ORDER BY rowid").all() as {
        payload: string;
      }[]
    ).map((row) => JSON.stringify(JSON.parse(row.payload).message.message.content));
  const at = async (now: number) => {
    db.prepare('UPDATE pack_coding_pr_ledger SET read_at = ?').run(now);
    await sweep(now);
  };
  const ledger = (state: string, since: number) =>
    db
      .prepare(
        `INSERT INTO pack_coding_pr_ledger
           (repo, number, title, branch, head, state, state_since, owner, read_at)
         VALUES ('acme/app', 7, 'Ship it', 'ship', ?, ?, ?, ?, ?)
         ON CONFLICT(repo, number) DO UPDATE SET state = excluded.state,
           state_since = excluded.state_since`
      )
      .run(HEAD, state, since, JSON.stringify(ref), since);
  const waitsForMerge = (url = URL) =>
    store.updateTodo(
      store.getTodo('todo-1')!,
      {
        state: 'blocked',
        blockedBy: 'waiting',
        wait: {
          since: T0,
          until: { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } },
          reviewAt: T0 + 7 * DAY,
          resumeWorker: true,
        },
      },
      T0
    );
  const comment = (body: string, occurredAt: number, actor = 'review-bot[bot]') => {
    const id = `comment-${comments++}`;
    new SessionExternalEventStore(db).store({
      id,
      spaceId: 'sessions',
      source: 'github',
      topic: 'github/acme/app/pull_request/7.comment_polled',
      dedupeKey: id,
      occurredAt,
      ingestedAt: occurredAt,
      summary: 'comment',
      payload: {
        eventType: 'issue_comment',
        actor,
        actorType: actor.endsWith('[bot]') ? 'Bot' : 'User',
        body,
      },
    });
  };
  const runs = (...rows: [head: string, verdict: string][]) =>
    [
      '### Review status',
      '| # | commit | verdict |',
      ...rows.map(([head, verdict], index) => `| ${index + 1} | \`${head}\` | ${verdict} |`),
      `| SUM | | ${rows.at(-1)![1]} |`,
    ].join('\n');

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    createCodingPackTables(db, T0);
    const preference = db.prepare(
      `INSERT INTO neo_pack_preferences (pack, scope_kind, scope_key, key, value_json, set_by, set_at)
       VALUES ('coding', 'repo', 'acme/app', ?, ?, 'human', ?)`
    );
    preference.run('mergePolicy', '"review_bot"', T0);
    preference.run('reviewBot', '"review-bot"', T0);
    store = new NeoAskTodoRepository(db);
    sessions = new NeoTodoSessionRepository(db);
    const prs = new CodingTodoPrRepository(db);
    store.openMatter({
      id: 'ask-1',
      title: 'Cache layer',
      request: 'Build the cache layer',
      sessionId: ROOT,
      projectId: null,
      originMessageId: null,
      createdAt: T0,
    });
    const todo: NeoTodo = store.addTodo(
      'todo-1',
      'ask-1',
      {
        title: 'Ship it',
        doneWhen: 'Merged',
        check: null,
        named: null,
        instruction: 'Ship the change.',
        approvedAt: T0,
        dependsOn: [],
      },
      T0
    );
    sessions.create(todo.id, { verb: 'send', ref });
    sessions.recordRef(todo.id, ref, T0);
    store.updateTodo(todo, { state: 'doing', startedAt: T0 }, T0);
    sessions.recordLive(todo.id, 'done', undefined);
    prs.record(todo.id, [{ url: URL, state: 'OPEN', checks: 'passing' } as never], T0);
    ledger('waiting_review', T0);
    const packs = [
      {
        id: 'coding',
        todos: createCodingTodoPack(prs, async () => []),
        attention: { kinds: CODING_ATTENTION_KINDS, scan: scanCodingIdleOpenPrs(prs) },
      } as never as NeoPack,
    ];
    sweep = createNeoStepSweep(db, store, ROOT, {
      sessions,
      packs: () => packs,
      limits: () => ({ running: 6, perGroup: 3 }),
      scan: (now, waiting) =>
        Promise.all(packs.map((pack) => pack.attention?.scan?.(now, waiting) ?? [])).then((lists) =>
          lists.flat()
        ),
      tell: createNeoAttention({
        kinds: () => [...NEO_ATTENTION_KINDS, ...CODING_ATTENTION_KINDS],
        read: () => ({ covered: false, latestReportAt: null }),
        ...neoAttentionDelivery(db, () => ROOT),
        dropped: () => {},
      }),
      failed: (_event, error) => {
        throw error;
      },
    });
  });
  afterEach(() => db.close());

  test('reaches Neo as a stuck step after the two-hour review wait and batching delay, then the helper while it lasts', async () => {
    await at(T0 + 2 * HOUR - MINUTE);
    expect(rounds()).toEqual([]);
    await at(T0 + 2 * HOUR + 10 * MINUTE);
    expect(rounds()).toHaveLength(1);
    expect(rounds()[0]).toContain('Stuck');
    expect(rounds()[0]).toContain(URL);
    expect(rounds()[0]).toContain('for 2 h');
    await at(T0 + 2 * HOUR + 50 * MINUTE);
    expect(rounds()).toHaveLength(1);
    expect(sweep.helped).toEqual([expect.stringContaining(URL)]);
  });

  test('reaches Neo after the timeout wait and batching delay when the bot reports a timeout, quoting the bot', async () => {
    comment(FAILURE, T0 + 35 * MINUTE);
    comment(runs(['60b7d3f', 'changes'], ['c467466', 'failed']), T0 + 35 * MINUTE + 1_000);
    await at(T0 + 64 * MINUTE);
    expect(rounds()).toEqual([]);
    await at(T0 + 76 * MINUTE);
    expect(rounds()).toEqual([expect.stringContaining(FAILURE)]);
    expect(rounds()[0]).toContain(URL);
  });

  test('a failure recorded while CI was still red counts once the head waits on review alone', async () => {
    comment(FAILURE, T0);
    comment(runs(['c467466', 'failed']), T0 + 1_000);
    ledger('waiting_review', T0 + 10 * MINUTE);
    await at(T0 + 51 * MINUTE);
    expect(rounds()).toEqual([expect.stringContaining(FAILURE)]);
  });

  test.each<[string, () => void]>([
    ['a review of this head is running', () => comment(runs(['c467466', 'in progress']), T0)],
    [
      'a failed review of this head is running again',
      () => {
        comment(FAILURE, T0);
        comment(runs(['c467466', 'failed']), T0 + 1_000);
        comment(runs(['c467466', 'failed'], ['c467466', 'in progress']), T0 + 20 * MINUTE);
      },
    ],
    [
      'the failure was on an earlier head',
      () => {
        comment(FAILURE, T0);
        comment(runs(['60b7d3f', 'failed']), T0 + 1_000);
      },
    ],
    [
      'someone other than the review bot wrote about a failure',
      () => comment(runs(['c467466', 'failed']), T0, 'someone'),
    ],
  ])('stays quiet before two hours when %s', async (_name, arrange) => {
    arrange();
    await at(T0 + 2 * HOUR - MINUTE);
    expect(rounds()).toEqual([]);
  });

  test('a ledger that stopped refreshing proves no missing verdict', async () => {
    await sweep(T0 + 5 * HOUR);
    expect(rounds()).toEqual([]);
  });

  test('stays quiet while the human holds the sign-off card', async () => {
    openHumanCard(
      store,
      'signoff',
      'ask-1',
      {
        text: 'Merge it?',
        kind: 'yesno',
        options: null,
        multiple: false,
        noLabel: null,
        yesLabel: null,
        todos: ['todo-1'],
      },
      T0
    );
    await at(T0 + DAY + 10 * MINUTE);
    expect(rounds()).toEqual([]);
  });

  test('hands over to the human after a day, naming the pull request', async () => {
    for (const hours of [2, 3, 4, 27]) await at(T0 + hours * HOUR);
    const cards = store.listQuestions('ask-1').filter((card) => card.state === 'open');
    expect(cards.map((card) => card.text)).toEqual([expect.stringContaining(URL)]);
  });

  test('a conflict reaches Neo, then the helper, although the todo waits for that pull request to merge', async () => {
    waitsForMerge();
    ledger('dirty', T0);
    db.prepare('UPDATE pack_coding_pr_ledger SET nudges = 3').run();
    await at(T0 + HOUR - MINUTE);
    expect(rounds()).toEqual([]);
    await at(T0 + HOUR + 10 * MINUTE);
    expect(rounds()).toEqual([expect.stringContaining(URL)]);
    expect(rounds()[0]).toContain('in conflict with its base');
    await at(T0 + HOUR + 50 * MINUTE);
    expect(rounds()).toHaveLength(1);
    expect(sweep.helped).toEqual([expect.stringContaining('in conflict with its base')]);
  });

  test('a draft without a push for a day reaches Neo although the todo waits for its merge', async () => {
    waitsForMerge();
    ledger('draft', T0);
    await at(T0 + DAY - MINUTE);
    expect(rounds()).toEqual([]);
    await at(T0 + DAY + 10 * MINUTE);
    expect(rounds()).toEqual([expect.stringContaining(URL)]);
    expect(rounds()[0]).toContain('draft');
  });

  test('a repository can shorten the review and draft limits', async () => {
    const limit = db.prepare(
      `INSERT INTO neo_pack_preferences (pack, scope_kind, scope_key, key, value_json, set_by, set_at)
       VALUES ('coding', 'repo', 'acme/app', ?, '1', 'human', ?)`
    );
    limit.run('wait.review', T0);
    limit.run('wait.draft', T0);
    await at(T0 + HOUR - MINUTE);
    expect(rounds()).toEqual([]);
    await at(T0 + HOUR + 10 * MINUTE);
    expect(rounds()).toEqual([expect.stringContaining('waiting for a review verdict')]);
    waitsForMerge();
    ledger('draft', T0 + 2 * HOUR);
    await at(T0 + 3 * HOUR - MINUTE);
    expect(rounds()).toHaveLength(1);
    await at(T0 + 3 * HOUR + 10 * MINUTE);
    expect(rounds()[1]).toContain('draft without a push for 1 h');
  });

  test('a conflict stays quiet while the worker runs or the todo waits for another pull request', async () => {
    ledger('dirty', T0);
    waitsForMerge('https://github.com/acme/app/pull/8');
    await at(T0 + HOUR);
    expect(rounds()).toEqual([]);
    waitsForMerge();
    sessions.recordLive('todo-1', 'running', undefined);
    await at(T0 + 2 * HOUR);
    expect(rounds()).toEqual([]);
  });
});
