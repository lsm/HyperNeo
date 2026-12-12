import { createNeoPackPreferencesTable } from '../../../../src/storage/schema/m426-neo-pack-preferences.ts';
import { describe, expect, test } from 'bun:test';
import { createCodingPack } from '../../../../src/lib/neo/packs/coding/pack.ts';
import { CodingPrEventRepository } from '../../../../src/lib/neo/packs/coding/pr-events.ts';
import { CodingPrLedgerRepository } from '../../../../src/lib/neo/packs/coding/pr-ledger.ts';
import { CodingPrSweepRepository } from '../../../../src/lib/neo/packs/coding/pr-sweep.ts';
import { CodingTodoPrRepository } from '../../../../src/lib/neo/packs/coding/todo-prs.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { WorkTurnRepository } from '../../../../src/storage/repositories/work-turn-repository.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const ship = Date.now();
const pr = (number: number, more: Record<string, unknown> = {}) => ({
  number,
  title: `Synthetic PR ${number}`,
  headRefName: `b${number}`,
  headRefOid: `h${number}`,
  state: 'OPEN',
  isDraft: false,
  mergeable: 'MERGEABLE',
  reviewDecision: null,
  closedAt: null,
  createdAt: new Date(ship + 60_000).toISOString(),
  author: { login: 'synthetic', __typename: 'User' },
  ...more,
});

function setup() {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  createTables(db);
  createNeoPackPreferencesTable(db);
  createCodingPackTables(db);
  let nodes: unknown[] = [];
  const pack = createCodingPack({
    database: () => db,
    readPrs: async () => [],
    todoPrs: new CodingTodoPrRepository(db),
    prLedger: new CodingPrLedgerRepository(db),
    prEvents: new CodingPrEventRepository(db),
    prSweep: new CodingPrSweepRepository(db),
    projectRepos: () => ['synthetic/a'],
    readLedgerRepo: async (repo) => ({
      data: {
        rateLimit: { remaining: 4000 },
        repository: {
          nameWithOwner: repo,
          open: { pageInfo: { hasNextPage: false }, nodes },
          done: { nodes: [] },
        },
      },
    }),
    attend: async () => true,
    prSweepDeps: { tell: async () => true, wake: async () => false },
  });
  return {
    db,
    cycle: async (rows: unknown[], now = ship + 120_000) => {
      nodes = rows;
      await pack.sweep!(now);
    },
  };
}

const owner = (db: Database) =>
  db.prepare("SELECT owner FROM pack_coding_pr_ledger WHERE repo = 'synthetic/a'").get();

test('a pack with a stubbed ledger reader reads no issues from GitHub', async () => {
  const f = setup();
  await f.cycle([]);
  expect(f.db.prepare('SELECT count(*) AS n FROM pack_coding_issue_watch').get()).toEqual({ n: 0 });
});

describe('coding pack PR owner from the ledger sweep', () => {
  const turn = (url: string, complete: boolean) => ({
    id: 'turn-1',
    startedAt: ship,
    endedAt: ship + 90_000,
    ended: 'end_turn',
    inputs: [],
    urls: [url],
    finalUrls: [url],
    complete,
    cursor: '{"seq":1,"consumed":0}',
  });
  const worker = { adapter: 'claude-desktop', id: 'worker' };
  const url = 'https://github.com/synthetic/a/pull/1';

  const markWorkerRunning = (db: Database, state: 'doing' | 'blocked') => {
    const store = new NeoAskTodoRepository(db);
    store.openMatter({
      id: 'ask',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'Work',
      request: 'Work',
      createdAt: 1,
    });
    store.addTodo(
      'todo',
      'ask',
      { title: 'Work', doneWhen: 'Done', check: null, instruction: 'Go', named: null },
      1
    );
    store.updateTodo(store.getTodo('todo')!, { state, startedAt: 2 }, 2);
    db.prepare(
      `INSERT INTO neo_todo_sessions (todo_id, target, ref, live_status)
       VALUES ('todo', '{}', ?, 'running')`
    ).run(JSON.stringify(worker));
  };

  test('the turn that produced a PR makes its session the owner', async () => {
    const { db, cycle } = setup();
    try {
      await new WorkTurnRepository(db).record(worker, [turn(url, true)]);
      await cycle([pr(1)]);
      expect(owner(db)).toEqual({ owner: JSON.stringify(worker) });
    } finally {
      db.close();
    }
  });

  test('naming a PR on a todo hands it to that session, ahead of the turn that produced it', async () => {
    const { db, cycle } = setup();
    try {
      markWorkerRunning(db, 'doing');
      db.prepare("UPDATE neo_todos SET check_json = ? WHERE id = 'todo'").run(
        JSON.stringify({ pack: 'coding', kind: 'pr_merged', params: { urls: [url] } })
      );
      await new WorkTurnRepository(db).record({ adapter: 'codex-desktop', id: 'producer' }, [
        turn(url, true),
      ]);
      await cycle([pr(1)]);
      expect(owner(db)).toEqual({ owner: JSON.stringify(worker) });
    } finally {
      db.close();
    }
  });
});

describe('coding pack schema', () => {
  test('the one-time unowned notice keeps no table', () => {
    const db = new Database(':memory:');
    try {
      db.exec(`CREATE TABLE pack_coding_pr_unowned_state (id INTEGER PRIMARY KEY CHECK (id = 1),
          activated_at INTEGER NOT NULL);
        INSERT INTO pack_coding_pr_unowned_state VALUES (1, 7)`);
      createCodingPackTables(db, 8);
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'pack_coding_pr_unowned%'").all()
      ).toEqual([]);
    } finally {
      db.close();
    }
  });
});
