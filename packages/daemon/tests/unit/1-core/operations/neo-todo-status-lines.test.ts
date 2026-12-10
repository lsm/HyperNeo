import { expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NeoAskEntry } from '@hyperneo/shared/types/neo-ask';
import type { NeoWorkPr } from '@hyperneo/shared/types/neo-snapshot';
import {
  createNeoDoneTodosOperations,
  createNeoMatterReadOperations,
} from '../../../../src/lib/neo/matter-entries.ts';
import {
  CodingTodoPrRepository,
  createCodingTodoPack,
} from '../../../../src/lib/neo/packs/coding/todo-prs.ts';
import { bindGateway, DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { NeoMatterRepository } from '../../../../src/storage/repositories/neo-matter-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const pr = (number: number, state: NeoWorkPr['state']): NeoWorkPr => ({
  url: `https://github.com/acme/app/pull/${number}`,
  state,
  checks: 'passing',
  review: 'none',
});

test('a work card reads every pull request status in one worker request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'todo-status-lines-'));
  const path = join(dir, 'synthetic.db');
  const db = new Database(path);
  const worker = new Database(path);
  try {
    runMigrations(db, () => {});
    createTables(db);
    const store = new NeoMatterRepository(db);
    const prs = new CodingTodoPrRepository(db);
    const pack = { id: 'coding', describe: 'Synthetic', instructions: () => null };
    const packs = [{ ...pack, todos: createCodingTodoPack(prs, async () => null) }];
    packs[0].todos.schema(db);
    store.openMatter({
      id: 'work',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'Work',
      request: 'Work',
      createdAt: 1,
    });
    const check = { pack: 'coding', kind: 'pr_merged', params: {} };
    const add = (id: string, state: 'doing' | 'done', report: string | null = null) => {
      const draft = { title: id, doneWhen: 'Merged', check, instruction: 'Do it', named: null };
      store.updateTodo(store.addTodo(id, 'work', draft, 1), { state, report }, 2);
    };
    add('ledger', 'doing');
    add('open', 'doing');
    add('none', 'doing');
    add('merged', 'done');
    add('reported', 'done', 'Finished without a pull request');
    prs.record('ledger', [pr(1, 'OPEN'), pr(2, 'MERGED')], 1);
    prs.record('open', [pr(3, 'OPEN')], 1);
    prs.record('merged', [pr(4, 'MERGED')], 1);
    db.exec(`INSERT INTO pack_coding_pr_ledger (repo,number,title,branch,head,state,state_since,read_at)
      VALUES ('acme/app',1,'One','one','abc','waiting_human',1,1)`);
    bindGateway(db, new DbGateway(path, worker));
    const onMain = spyOn(db, 'prepare');
    const inWorker = spyOn(worker, 'prepare');
    const admit = <T>(caller: T) => ({ value: caller });
    const [card] = createNeoMatterReadOperations(
      store,
      () => packs,
      admit,
      async (todos) => [...todos]
    );
    const read = (await card.execute(card.inputSchema.parse({ matterId: 'work' }), {
      source: 'rpc',
    })) as { entry: NeoAskEntry };
    expect(Object.fromEntries(read.entry.todos.map((todo) => [todo.id, todo.status]))).toEqual({
      ledger: '#1 waiting on the human; #2 merged',
      open: '#3 open, waiting on review',
      none: 'In progress',
      merged: '#4 merged',
      reported: 'Session says it is done; no PR found',
    });
    expect(onMain.mock.calls.map(([sql]) => sql)).toEqual([]);
    expect(
      inWorker.mock.calls.filter(([sql]) => sql.includes('pack_coding_todo_prs'))
    ).toHaveLength(1);

    const [done] = createNeoDoneTodosOperations(
      store,
      new NeoTodoSessionRepository(db),
      () => packs,
      admit
    );
    const page = (await done.execute(done.inputSchema.parse({ matterId: 'work', limit: 1 }), {
      source: 'rpc',
    })) as { todos: { id: string; status: string }[] };
    expect(page.todos.map((todo) => [todo.id, todo.status])).toEqual([['merged', '#4 merged']]);
    expect(onMain.mock.calls.map(([sql]) => sql)).toEqual([]);
  } finally {
    worker.close();
    db.close();
    rmSync(dir, { recursive: true });
  }
});
