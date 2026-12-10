import { describe, expect, spyOn, test } from 'bun:test';
import type { NeoWorkPr } from '@hyperneo/shared/types/neo-snapshot';
import {
  CodingTodoPrRepository,
  createCodingTodoPack,
} from '../../../../src/lib/neo/packs/coding/todo-prs.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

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
