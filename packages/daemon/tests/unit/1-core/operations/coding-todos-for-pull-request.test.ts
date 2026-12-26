import { describe, expect, spyOn, test } from 'bun:test';
import type { NeoWorkPr } from '@hyperneo/shared/types/neo-snapshot';
import {
  CodingTodoPrRepository,
  createCodingTodoPack,
} from '../../../../src/lib/neo/packs/coding/todo-prs.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { bindGateway, DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { codingMergeSignoffWrites } from '../../../../src/lib/neo/packs/coding/merge-signoff-write.ts';
import { codingMergeSignoffId } from '../../../../src/lib/neo/packs/coding/merge-signoff.ts';
import {
  CODING_MERGE_PRESS,
  CODING_MERGE_SIGNOFF,
} from '../../../../src/lib/neo/packs/coding/merge-signoff-text.ts';

const head = 'a'.repeat(40);
const url = (number: number) => `https://github.com/acme/app/pull/${number}`;
const pr = (number: number, more: Partial<NeoWorkPr> = {}): NeoWorkPr => ({
  url: url(number),
  state: 'OPEN',
  checks: 'passing',
  review: 'none',
  head,
  ...more,
});

function setup() {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  const todos = new NeoAskTodoRepository(db);
  for (const id of ['open', 'closed'])
    todos.openMatter({
      id,
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'Synthetic',
      request: 'Synthetic',
      createdAt: 1,
    });
  const repo = new CodingTodoPrRepository(db);
  createCodingTodoPack(repo, async () => []).schema(db);
  const todo = (
    id: string,
    matter: string,
    recorded: NeoWorkPr[],
    plan = false,
    named = url(90)
  ) => {
    todos.addTodo(
      id,
      matter,
      {
        title: 'Synthetic',
        doneWhen: 'Merged',
        check: { pack: 'coding', kind: 'pr_merged', params: { urls: [named] } },
        instruction: 'Synthetic',
        named: null,
        plan,
      },
      1
    );
    if (recorded.length) repo.record(id, recorded, 2);
  };
  return { db, repo, todo };
}

describe('finding the todos of one pull request', () => {
  test('matches the recorded address exactly, whatever its letter case', () => {
    const { db, repo, todo } = setup();
    todo('match', 'open', [pr(1), { ...pr(7), url: url(7).replace('acme/app', 'Acme/App') }]);
    todo('longer-number', 'open', [pr(70)]);
    todo('merged', 'open', [pr(7, { state: 'MERGED' })]);
    todo('other-head', 'open', [pr(7, { head: 'b'.repeat(40) })]);
    todo('closed-matter', 'closed', [pr(7)]);
    db.prepare("UPDATE neo_matters SET status = 'done' WHERE id = 'closed'").run();
    repo.stageFacts.observeHead(url(7), head, 3);
    try {
      expect(repo.mergeCardReceipts(url(7), head)).toEqual([{ askId: 'open', todoId: 'match' }]);
      expect(repo.hasMergeCardTracking(url(7))).toBe(true);
      expect(repo.hasMergeCardTracking(url(8))).toBe(false);
      expect(repo.hasMergeCardTracking(url(90))).toBe(true);
    } finally {
      db.close();
    }
  });

  test('finds plans by recorded pull request in any matter, and by named one in open matters', () => {
    const { db, repo, todo } = setup();
    todo('recorded', 'closed', [pr(7)], true, url(7));
    todo('named', 'open', [], true, url(7));
    todo('named-in-closed-matter', 'closed', [], true, url(7));
    todo('another-plan', 'open', [], true, url(8));
    todo('not-a-plan', 'open', [pr(7)], false, url(7));
    db.prepare("UPDATE neo_matters SET status = 'done' WHERE id = 'closed'").run();
    try {
      expect(
        repo
          .plansForPr(url(7))
          .map(({ id }) => id)
          .sort()
      ).toEqual(['named', 'recorded']);
      expect(repo.plansForPr(url(9))).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('never walks every todo, even when stored statistics undercount them', () => {
    const { db, repo, todo } = setup();
    todo('match', 'open', [pr(7)], true, url(7));
    db.exec(`ANALYZE;
      DELETE FROM sqlite_stat1 WHERE tbl IN ('neo_todos', 'pack_coding_todo_prs');
      INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES
        ('neo_todos', 'sqlite_autoindex_neo_todos_1', '2386 1'),
        ('pack_coding_todo_prs', 'sqlite_autoindex_pack_coding_todo_prs_1', '4800 1');
      ANALYZE sqlite_schema`);
    const prepare = db.prepare.bind(db);
    const statements: string[] = [];
    const spy = spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      statements.push(sql);
      return prepare(sql);
    }) as typeof db.prepare);
    try {
      repo.mergeCardReceipts(url(7), head);
      repo.hasMergeCardTracking(url(7));
      expect(repo.plansForPr(url(7)).map(({ id }) => id)).toEqual(['match']);
    } finally {
      spy.mockRestore();
    }
    const lookups = statements.filter((sql) => sql.includes('lower(json_extract'));
    expect(lookups).toHaveLength(3);
    for (const sql of lookups) {
      const bindings = sql.includes('?2') ? [url(7), head] : [url(7)];
      const plan = (
        prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...bindings) as { detail: string }[]
      ).map(({ detail }) => detail);
      expect(plan.filter((step) => /^(SCAN|BLOOM FILTER ON) (t|neo_todos)\b/.test(step))).toEqual(
        []
      );
    }
    expect(statements.some((sql) => /matter_id IN \(SELECT value FROM json_each/.test(sql))).toBe(
      false
    );
    db.close();
  });
});

describe('readMergeConsent', () => {
  function remote() {
    const stored = setup();
    const main = new Database(':memory:');
    const gateway = new DbGateway(':memory:', stored.db);
    bindGateway(main, gateway);
    const repo = new CodingTodoPrRepository(main);
    return {
      ...stored,
      consent: (number: number) => repo.readMergeConsent(url(number), head),
      close: async () => {
        await gateway.close();
        main.close();
      },
    };
  }

  test('answers from the database reader, never on the calling connection', async () => {
    const f = remote();
    f.todo('plain', 'open', [pr(6)]);
    f.todo('unsigned', 'open', [pr(7)], true, url(7));
    f.todo('failed', 'open', [pr(8)], true, url(8));
    f.db
      .prepare("UPDATE neo_todos SET state = 'blocked', blocked_by = 'failure' WHERE id = 'failed'")
      .run();
    try {
      expect(await f.consent(6)).toBeUndefined();
      expect(await f.consent(7)).toBe(false);
      expect(await f.consent(8)).toBe('withdrawn');
    } finally {
      await f.close();
    }
  });

  test('a signed merge card lets a pull request without a plan through, for its head only', async () => {
    const f = remote();
    f.todo('plain', 'open', [pr(6)]);
    const store = new NeoAskTodoRepository(f.db);
    const card = codingMergeSignoffId(url(6), head);
    store.askQuestion(
      card,
      'open',
      {
        text: 'Merge?',
        kind: 'choice',
        options: ['Merge'],
        multiple: false,
        yesLabel: null,
        noLabel: null,
      },
      1
    );
    f.db.exec(
      `UPDATE neo_questions SET cause = '${CODING_MERGE_SIGNOFF}', state = 'answered',
        answered_by = 'button', answer = '${JSON.stringify(CODING_MERGE_PRESS)}'`
    );
    try {
      expect(await f.consent(6)).toBe(true);
      expect(new CodingTodoPrRepository(f.db).mergeConsent(url(6), 'b'.repeat(40))).toBeUndefined();
    } finally {
      await f.close();
    }
  });
});

describe('asking the human to sign a merge', () => {
  const facts = {
    ok: true,
    head,
    state: 'OPEN',
    draft: false,
    mergeable: 'MERGEABLE',
    passingCommitStatus: true,
    requiredCi: { count: 1, head, green: true },
    threads: { head, unresolved: 0 },
    reviews: [],
    files: [],
    labels: ['human-merge'],
  } as const;
  const policy = {
    mergeBy: 'daemon',
    mergePolicy: 'review_bot',
    reviewBot: 'bot',
    humanSignoff: ['label:human-merge'],
  } as const;

  function asking() {
    const f = setup();
    f.repo.stageFacts.observeHead(url(7), head, 3);
    const gateway = new DbGateway(':memory:', f.db);
    return {
      ...f,
      store: new NeoAskTodoRepository(f.db),
      attach: (askId: string, titles: string[], count = titles.length) =>
        gateway.call(
          codingMergeSignoffWrites,
          'attach',
          url(7),
          head,
          askId,
          count,
          titles.map((title) => ({
            daemonId: 'daemon',
            artifactId: title,
            title,
            kind: 'image' as const,
            byteLength: 100,
          }))
        ),
      ask: (body?: string) =>
        gateway.call(
          codingMergeSignoffWrites,
          'ask',
          url(7),
          body ? { ...facts, files: ['Panel.tsx'], body } : facts,
          policy
        ),
      close: async () => {
        await gateway.close();
        f.db.close();
      },
    };
  }

  test('requires both comparison labels before capturing UI previews', async () => {
    const f = asking();
    f.todo('match', 'open', [pr(7)]);
    const root = `https://github.com/acme/app/raw/${head}`;
    const pair = (left: string, right: string) =>
      `![${left}](${root}/one.png) ![${right}](${root}/two.png)`;
    try {
      expect(await f.ask(pair('After', 'After'))).toBe('screenshots');
      expect(await f.ask(pair('Home', 'Settings'))).toBe('screenshots');
      expect(await f.ask(pair('Before', 'After'))).toMatchObject({ askId: 'open' });
      expect(f.store.listQuestions('open')).toHaveLength(0);
    } finally {
      await f.close();
    }
  });

  test('a text-only signature cannot authorize a newly required comparison', async () => {
    const f = asking();
    f.todo('match', 'open', [pr(7)]);
    try {
      expect(await f.ask()).toBe(true);
      f.db.exec(`UPDATE neo_questions SET state = 'answered', answered_by = 'button',
        answer = '${JSON.stringify(CODING_MERGE_PRESS)}'`);
      expect(f.repo.mergeConsent(url(7), head, 'new-comparison')).toBeUndefined();
      const root = `https://github.com/acme/app/raw/${head}`;
      expect(await f.ask(`![Before](${root}/one.png) ![After](${root}/two.png)`)).toMatchObject({
        askId: 'open',
      });
    } finally {
      await f.close();
    }
  });

  test('opens one card and keeps waiting on it', async () => {
    const f = asking();
    f.todo('match', 'open', [pr(7)]);
    try {
      expect(await f.ask()).toBe(true);
      expect(await f.ask()).toBe(true);
      expect(f.store.listQuestions('open')).toMatchObject([
        {
          id: codingMergeSignoffId(url(7), head),
          cause: CODING_MERGE_SIGNOFF,
          state: 'open',
          todoId: 'match',
        },
      ]);
    } finally {
      await f.close();
    }
  });

  test('fills a missing comparison on the same open card only for its current owner and head', async () => {
    const f = asking();
    f.todo('match', 'open', [pr(7)]);
    try {
      expect(await f.ask()).toBe(true);
      expect(await f.attach('other', ['Before'])).toBe(false);
      expect(await f.attach('open', ['Before'])).toBe(true);
      expect(await f.ask()).toBe(true);
      expect(await f.attach('open', ['Before', 'After'])).toBe(true);
      expect(await f.attach('open', ['Before'])).toBe(false);
      f.repo.stageFacts.observeHead(url(7), 'b'.repeat(40), 5);
      expect(await f.attach('open', ['Before', 'After', 'More'])).toBe(false);
      expect(f.store.listQuestions('open')).toMatchObject([
        {
          id: codingMergeSignoffId(url(7), head),
          state: 'open',
          artifacts: [{ title: 'Before' }, { title: 'After' }],
        },
      ]);
    } finally {
      await f.close();
    }
  });

  test('keeps previously saved images across disjoint partial refreshes', async () => {
    const f = asking();
    f.todo('match', 'open', [pr(7)]);
    try {
      expect(await f.ask()).toBe(true);
      expect(await f.attach('open', ['Before'], 3)).toBe(true);
      expect(await f.attach('open', ['Before'], 3)).toBe(false);
      expect(await f.attach('open', ['After', 'Detail'], 3)).toBe(true);
      expect(f.store.listQuestions('open')).toMatchObject([
        {
          artifacts: [{ title: 'Before' }, { title: 'After' }, { title: 'Detail' }],
        },
      ]);
    } finally {
      await f.close();
    }
  });

  test('opens nothing for a pull request no single request owns, or whose step waits', async () => {
    const f = asking();
    try {
      expect(await f.ask()).toBe(false);
      f.todo('one', 'open', [pr(7)]);
      f.todo('two', 'closed', [pr(7)]);
      expect(await f.ask()).toBe(false);
      f.db.exec("UPDATE neo_matters SET status = 'done' WHERE id = 'closed'");
      f.db.exec("UPDATE neo_todos SET state = 'blocked', blocked_by = 'held' WHERE id = 'one'");
      expect(await f.ask()).toBe(false);
      expect(f.store.listQuestions('open')).toEqual([]);
    } finally {
      await f.close();
    }
  });
});
