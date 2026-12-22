import { expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { createCodingPack } from '../../../../src/lib/neo/packs/coding/pack.ts';
import { CodingPrEventRepository } from '../../../../src/lib/neo/packs/coding/pr-events.ts';
import { CodingPrLedgerRepository } from '../../../../src/lib/neo/packs/coding/pr-ledger.ts';
import { CodingPrSweepRepository } from '../../../../src/lib/neo/packs/coding/pr-sweep.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { CodingTodoPrRepository } from '../../../../src/lib/neo/packs/coding/todo-prs.ts';
import { bindGateway, DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { NeoMatterRepository } from '../../../../src/storage/repositories/neo-matter-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

test('a design plan check reads its pull request without using the main connection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'plan-ready-'));
  const path = join(dir, 'synthetic.db');
  const db = new Database(path);
  const worker = new Database(path);
  try {
    runMigrations(db, () => {});
    createTables(db);
    createCodingPackTables(db, 0);
    const store = new NeoMatterRepository(db);
    const todoPrs = new CodingTodoPrRepository(db);
    const pack = createCodingPack({
      database: () => db,
      readPrs: async () => [],
      projectRepos: () => ['acme/app'],
      prLedger: new CodingPrLedgerRepository(db),
      prEvents: new CodingPrEventRepository(db),
      prSweep: new CodingPrSweepRepository(db),
      todoPrs,
      readLedgerRepo: async () => null,
      attend: async () => true,
      prSweepDeps: { tell: async () => true, wake: async () => true },
    });
    store.openMatter({
      id: 'work',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'Work',
      request: 'Work',
      createdAt: 1,
    });
    const add = (id: string, number: number | null): NeoTodo => {
      const check = { pack: 'coding', kind: 'pr_merged', params: {} };
      const draft = { title: id, doneWhen: 'Merged', check, instruction: 'Do it', named: null };
      const todo = store.addTodo(id, 'work', draft, 1);
      const url = `https://github.com/acme/app/pull/${number}`;
      if (number)
        todoPrs.record(id, [{ url, state: 'OPEN', checks: 'passing', review: 'none' }], 1);
      return todo;
    };
    const ledger = (number: number, state: string) =>
      db
        .prepare(`INSERT INTO pack_coding_pr_ledger
          (repo,number,title,branch,head,state,state_since,read_at)
          VALUES ('acme/app',?,'Plan','plan',?,?,1,1)`)
        .run(number, `head-${number}`, state);
    const cases: [NeoTodo, object][] = [
      [add('missing', null), { reason: 'design_pr_missing' }],
      [add('unobserved', 1), { reason: 'design_pr_unobserved' }],
      [add('closed', 2), { reason: 'design_pr_closed', terminal: true }],
      [add('merged', 3), { ready: true, revision: 'head-3', merged: true }],
      [add('draft', 4), { reason: 'draft' }],
    ];
    ledger(2, 'closed');
    ledger(3, 'merged');
    ledger(4, 'draft');
    const revisionReads = spyOn(db, 'prepare');
    expect(todoPrs.planRevision(cases[3][0])).toEqual({ revision: 'head-3', merged: true });
    const statements = revisionReads.mock.calls.map(([sql]) => sql);
    revisionReads.mockRestore();
    const ledgerReads = statements.filter((sql) => sql.includes('FROM pack_coding_pr_ledger'));
    expect(ledgerReads).toHaveLength(1);
    const queryPlan = db.prepare(`EXPLAIN QUERY PLAN ${ledgerReads[0]}`).all('acme/app', 3) as {
      detail: string;
    }[];
    expect(queryPlan.map(({ detail }) => detail)).toEqual([
      expect.stringMatching(/^SEARCH .* \(repo=\? AND number=\?\)$/),
    ]);
    expect(statements.filter((sql) => sql.includes('FROM pack_coding_todo_prs'))).toHaveLength(1);
    bindGateway(db, new DbGateway(path, worker));
    const onMain = spyOn(db, 'prepare');
    for (const [todo, expected] of cases)
      expect<object>(await pack.todos!.plan!.ready(todo)).toEqual(expected);
    expect(onMain.mock.calls.map(([sql]) => sql)).toEqual([]);
  } finally {
    worker.close();
    db.close();
    rmSync(dir, { recursive: true });
  }
});
