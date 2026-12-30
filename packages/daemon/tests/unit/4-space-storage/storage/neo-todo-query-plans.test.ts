import { describe, expect, test } from 'bun:test';
import {
  syntheticTodoDb,
  todoPlan,
  todoQueries,
} from '../../../../../../.claude/skills/verify/todo-query-plans.ts';
import { codingLedgerReads } from '../../../../src/lib/neo/packs/coding/pr-ledger.ts';
import { createCodingPackTables } from '../../../../src/lib/neo/packs/coding/schema/coding-tables.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoMatterRepository } from '../../../../src/storage/repositories/neo-matter-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { workCleanupReads } from '../../../../src/storage/repositories/work-cleanup-worker.ts';
import { readCatchUpWorkers } from '../../../../src/storage/repositories/work-delivery-input-repository.ts';
import { workStartedSessionReads } from '../../../../src/storage/repositories/work-started-sessions-worker.ts';
import { recordWorkTurns } from '../../../../src/storage/repositories/work-turn-repository.ts';
import { runMigration456 } from '../../../../src/storage/schema/m456-neo-todo-query-indexes.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

describe('Neo todo query plans at observed row counts', () => {
  test('fresh table creation works before the Neo tables exist', () => {
    const db = new Database(':memory:');
    try {
      createTables(db);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'sessions'").get()).toEqual({
        name: 'sessions',
      });
    } finally {
      db.close();
    }
    const started = new Database(':memory:');
    try {
      runMigrations(started, () => {});
      createTables(started);
      expect(
        started
          .prepare("SELECT name FROM sqlite_master WHERE name = 'idx_neo_todo_sessions_ref'")
          .get()
      ).toEqual({ name: 'idx_neo_todo_sessions_ref' });
    } finally {
      started.close();
    }
  });

  test('synced activity reads only the workers it is asked about', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db, () => {});
      createTables(db);
      const add = db.prepare(`INSERT INTO work_sessions
        (adapter, id, name, status, last_activity_at, updated_at) VALUES (?, ?, 'W', 'done', 5, 0)`);
      for (const id of ['asked', 'other']) add.run('codex-desktop', id);
      add.run('hyperneo', 'waiting');
      db.prepare(`INSERT INTO sessions (id, title, workspace_path, created_at, last_active_at, status,
        config, metadata, processing_state) VALUES ('waiting', '', '/work', 'now', 'now', 'active', '{}', '{}', ?)`).run(
        JSON.stringify({ status: 'waiting_for_input', pendingQuestion: { toolUseId: 'question' } })
      );
      const statements: string[] = [];
      const rows = new NeoTodoSessionRepository({
        prepare: (sql: string) => (statements.push(sql), db.prepare(sql)),
      } as never).syncedActivity([
        { adapter: 'codex-desktop', id: 'asked' },
        { adapter: 'hyperneo', id: 'waiting' },
        { adapter: 'codex-desktop', id: 'other', daemon: 'elsewhere' },
        { adapter: 'codex-desktop', id: 'missing' },
      ]);
      expect(rows).toEqual([
        {
          adapter: 'codex-desktop',
          id: 'asked',
          status: 'done',
          archived: 0,
          at: 5,
          pendingQuestionId: null,
        },
        {
          adapter: 'hyperneo',
          id: 'waiting',
          status: 'done',
          at: 5,
          archived: 0,
          pendingQuestionId: 'question',
        },
      ]);
      const plan = (
        db.prepare(`EXPLAIN QUERY PLAN ${statements[0]}`).all() as { detail: string }[]
      ).map((row) => row.detail);
      expect(plan.filter((detail) => /^SCAN (w|s)\b/.test(detail))).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('recovery locates doing todos without a full todo scan', () => {
    const db = syntheticTodoDb();
    try {
      const plan = todoPlan(db, todoQueries.recovery, []);
      expect(plan.some((detail) => /^SCAN t\b/.test(detail))).toBe(false);
    } finally {
      db.close();
    }
  });

  test('open and child requests are found without reading every request', () => {
    const db = syntheticTodoDb();
    const statements: string[] = [];
    const spy = new Proxy(db, {
      get: (target, key) =>
        key === 'prepare'
          ? (sql: string) => (statements.push(sql), target.prepare(sql))
          : Reflect.get(target, key),
    });
    try {
      const store = new NeoAskTodoRepository(spy);
      store.listOpenMatters();
      store.listChildMattersOf(['a0']);
      const [open, children] = statements;
      expect(todoPlan(db, open!, []).join()).toContain('idx_neo_matters_open');
      expect(todoPlan(db, children!, ['["a0"]']).join()).toContain('idx_neo_matters_parent');
    } finally {
      db.close();
    }
  });

  const none = undefined as never;
  test.each([
    [
      'reusableWorkers',
      (db: never) =>
        workStartedSessionReads.run(
          db,
          { method: 'reusableWorkers', args: ['hyperneo', 't', 'neo'] },
          none
        ),
    ],
    [
      'slotWorkers',
      (db: never) =>
        workStartedSessionReads.run(db, { method: 'slotWorkers', args: ['hyperneo'] }, none),
    ],
    ['owners', (db: never) => workCleanupReads.run(db, { method: 'owners', args: [] }, none)],
    ['catchUpWorkers', (db: never) => readCatchUpWorkers.run(db, 0, none)],
  ])('%s never reads a whole list again for each worker', (_, read) => {
    const db = new Database(':memory:');
    try {
      runMigrations(db, () => {});
      createTables(db);
      const statements: string[] = [];
      read({ prepare: (sql: string) => (statements.push(sql), db.prepare(sql)) } as never);
      expect(statements.length).toBeGreaterThan(0);
      for (const sql of statements) {
        const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as {
          id: number;
          parent: number;
          detail: string;
        }[];
        const repeated = new Set<number>();
        for (const row of rows)
          if (row.detail.startsWith('CORRELATED') || repeated.has(row.parent)) repeated.add(row.id);
        expect(
          rows.filter((row) => repeated.has(row.id) && /^SCAN (?!request)/.test(row.detail))
        ).toEqual([]);
        expect(rows.filter((row) => row.detail === 'MATERIALIZE eligible')).toHaveLength(
          sql.includes('eligible') ? 1 : 0
        );
      }
    } finally {
      db.close();
    }
  });

  test('ledger owner facts read todo links and compactions from their indexes', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db, () => {});
      createTables(db);
      createCodingPackTables(db);
      const url = 'https://github.com/example/repo/pull/1';
      const ref = { adapter: 'hyperneo', id: 'worker' };
      db.exec(`INSERT INTO pack_coding_pr_ledger
        (repo, number, title, branch, head, state, state_since, read_at, created_at)
        VALUES ('example/repo', 1, 'Change', 'work', 'head', 'waiting_review', 1, 1, 105)`);
      recordWorkTurns.run(
        db,
        {
          ref,
          turns: [
            {
              id: 'turn',
              startedAt: 100,
              endedAt: 110,
              ended: 'success',
              inputs: [],
              urls: [url],
              finalUrls: [url],
              complete: true,
              cursor: '{"seq":1}',
            },
          ],
        },
        none
      );
      const statements: string[] = [];
      const facts = codingLedgerReads.run(
        { prepare: (sql: string) => (statements.push(sql), db.prepare(sql)) } as never,
        { method: 'ownerFacts', args: [] },
        none
      );
      expect(facts).toMatchObject([{ url, producer: ref }]);
      const plan = statements.flatMap((sql) =>
        (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(
          (row) => row.detail
        )
      );
      expect(plan).toContainEqual(
        expect.stringMatching(/^SCAN t USING COVERING INDEX idx_neo_todos_check_urls/)
      );
      expect(plan).toContainEqual(
        expect.stringMatching(/^SCAN f USING INDEX idx_pack_facts_worker_reuse/)
      );
    } finally {
      db.close();
    }
  });

  test('owners of one worker are looked up without reading every binding or release record', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db, () => {});
      createTables(db);
      const statements: string[] = [];
      workCleanupReads.run(
        { prepare: (sql: string) => (statements.push(sql), db.prepare(sql)) } as never,
        { method: 'owners', args: [[{ adapter: 'hyperneo', id: 'worker' }], '/work'] },
        none
      );
      const plan = statements.flatMap((sql) =>
        (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(
          (row) => row.detail
        )
      );
      expect(plan.filter((detail) => /^SCAN (s|f|peer|gone|neo_todos)\b/.test(detail))).toEqual([]);
      expect(plan).toContainEqual(
        expect.stringMatching(/^SEARCH s USING INDEX idx_neo_todo_sessions_worker/)
      );
      expect(plan).toContainEqual(
        expect.stringMatching(/^SCAN k USING (COVERING )?INDEX idx_pack_facts_release_kept/)
      );
    } finally {
      db.close();
    }
  });

  test('worker catch-up reads only the rows of open and just-finished todos', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db, () => {});
      createTables(db);
      const statements: string[] = [];
      readCatchUpWorkers.run(
        { prepare: (sql: string) => (statements.push(sql), db.prepare(sql)) } as never,
        0,
        none
      );
      expect(statements).toHaveLength(1);
      const plan = (
        db.prepare(`EXPLAIN QUERY PLAN ${statements[0]}`).all() as { detail: string }[]
      ).map((row) => row.detail);
      const uses = (index: string) => plan.filter((detail) => detail.includes(index)).length;
      expect({
        finished: uses('idx_neo_todos_finished'),
        inputs: uses('idx_work_delivery_inputs_todo'),
        notices: uses('SEARCH d USING INDEX idx_work_delivery_inputs_notice'),
        sessions: uses('SEARCH s USING INDEX sqlite_autoindex_neo_todo_sessions_1'),
        facts: uses('SEARCH f USING INDEX sqlite_autoindex_pack_facts_1'),
      }).toEqual({ finished: 1, inputs: 1, notices: 1, sessions: 1, facts: 1 });
    } finally {
      db.close();
    }
  });

  test('finished workers are picked from indexes, without opening every todo', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db, () => {});
      createTables(db);
      const statements: string[] = [];
      new NeoTodoSessionRepository({
        prepare: (sql: string) => (statements.push(sql), db.prepare(sql)),
      } as never).finishedWorkers(0);
      const query = statements.find((sql) => sql.includes('bound_workers'))!;
      const plan = (
        db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(0, '[]') as { detail: string }[]
      ).map((row) => row.detail);
      const uses = (detail: string) => plan.filter((row) => row.includes(detail)).length;
      expect({
        finished: uses('SEARCH t USING COVERING INDEX idx_neo_todos_state_times (state=?)'),
        open: uses('SEARCH neo_todos USING COVERING INDEX idx_neo_todos_state_times (state=?)'),
        named: uses('SCAN neo_todos USING INDEX idx_neo_todos_named_session'),
        completedPeer: uses('SEARCH peer USING INDEX idx_neo_todo_sessions_worker'),
        everySession: uses('SCAN o'),
      }).toEqual({ finished: 2, open: 1, named: 1, completedPeer: 1, everySession: 0 });
    } finally {
      db.close();
    }
  });

  test('the work list keeps unfinished requests first beside the newest finished ones', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db, () => {});
      createTables(db);
      db.exec(`INSERT INTO neo_matters (id, session_id, title, request, status, created_at, updated_at)
        VALUES ('open', 'neo', '', '', 'open', 1, 1), ('unfinished', 'neo', '', '', 'done', 1, 2),
          ('asking', 'neo', '', '', 'done', 1, 3), ('older', 'neo', '', '', 'done', 1, 4),
          ('newer', 'neo', '', '', 'done', 1, 5);
        INSERT INTO neo_todos (id, matter_id, position, title, done_when, state, created_at, updated_at)
        VALUES ('t1', 'unfinished', 0, '', '', 'doing', 1, 1), ('t2', 'older', 0, '', '', 'done', 1, 1);
        INSERT INTO neo_questions (id, matter_id, session_id, text, kind, state, created_at)
        VALUES ('q1', 'asking', NULL, '', 'reply', 'open', 1), ('q2', NULL, 'neo', '', 'reply', 'open', 1)`);
      const store = new NeoAskTodoRepository(db);
      const list = (limit: number, before?: { updatedAt: number; id: string }) =>
        store.listMatters(undefined, limit, true, before).map((matter) => matter.id);
      expect(list(1)).toEqual(['open', 'newer', 'asking', 'unfinished']);
      expect(list(2)).toEqual(['open', 'newer', 'older', 'asking', 'unfinished']);
      expect(list(2, { updatedAt: 5, id: 'newer' })).toEqual(['older']);
    } finally {
      db.close();
    }
  });

  test('removed todos are read only in the families of waiting matters', () => {
    const db = new Database(':memory:');
    try {
      runMigrations(db, () => {});
      createTables(db);
      const matter = db.prepare(`INSERT INTO neo_matters
        (id, parent_id, session_id, title, request, status, created_at, updated_at)
        VALUES (?, ?, 'neo', '', '', ?, 1, 1)`);
      const todo = db.prepare(`INSERT INTO neo_todos
        (id, matter_id, position, title, done_when, state, created_at, updated_at)
        VALUES (?, ?, 0, '', '', ?, 1, 1)`);
      const family = (name: string, waiting: string, removed: string) => {
        matter.run(name, null, 'open');
        for (const child of ['a', 'b']) matter.run(`${name}-${child}`, name, 'open');
        todo.run(`${name}-waiting`, `${name}${waiting}`, 'todo');
        todo.run(`${name}-removed`, `${name}${removed}`, 'removed');
      };
      family('same', '', '');
      family('child', '', '-a');
      family('parent', '-a', '');
      family('sibling', '-a', '-b');
      matter.run('unrelated', null, 'open');
      todo.run('unrelated-waiting', 'unrelated', 'blocked');
      matter.run('settled', null, 'done');
      todo.run('settled-waiting', 'settled', 'todo');
      todo.run('settled-removed', 'settled', 'removed');
      const statements: string[] = [];
      const spy = new Proxy(db, {
        get: (target, key) =>
          key === 'prepare'
            ? (sql: string) => (statements.push(sql), target.prepare(sql))
            : Reflect.get(target, key),
      });
      new NeoMatterRepository(spy).listAwaitingNeoDecision();
      const lookup = statements.find((sql) => sql.includes("'removed'"))!;
      expect((db.prepare(lookup).all() as { id: string }[]).map(({ id }) => id)).toEqual([
        'same',
        'child',
        'parent-a',
        'sibling-a',
      ]);
      expect(todoPlan(db, lookup, []).filter((detail) => /\bgone\b/.test(detail))).toEqual([
        expect.stringContaining('(state=? AND matter_id=?)'),
      ]);
    } finally {
      db.close();
    }
  });

  test('per-ask ordering does not need a temporary sort', () => {
    const db = syntheticTodoDb();
    try {
      expect(
        todoPlan(db, todoQueries.list, ['a0']).some((detail) => detail.includes('TEMP B-TREE'))
      ).toBe(false);
    } finally {
      db.close();
    }
  });

  test('the index migration can upgrade and restart without changing rows', () => {
    const db = syntheticTodoDb();
    try {
      const before = db.prepare('SELECT * FROM neo_todo_sessions ORDER BY todo_id').all();
      db.exec(`
        DROP INDEX idx_neo_todo_sessions_ref;
        DROP INDEX idx_neo_todos_state_ask;
        DROP INDEX idx_neo_todos_ask_order;
        ALTER TABLE neo_todos RENAME COLUMN matter_id TO ask_id;
      `);
      runMigration456(db);
      runMigration456(db);
      db.exec('ALTER TABLE neo_todos RENAME COLUMN ask_id TO matter_id');
      expect(db.prepare('SELECT * FROM neo_todo_sessions ORDER BY todo_id').all()).toEqual(before);
      expect(
        todoPlan(db, todoQueries.recovery, []).some((detail) => /^SCAN t\b/.test(detail))
      ).toBe(false);
    } finally {
      db.close();
    }
  });
});
