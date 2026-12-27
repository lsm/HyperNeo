import { describe, expect, test } from 'bun:test';
import { hostname } from 'node:os';
import type { NeoDriverTarget } from '../../../../src/lib/neo/driver-work.ts';
import { ChangeRecorder } from '../../../../src/storage/db-gateway/db-op.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { workCleanupReads } from '../../../../src/storage/repositories/work-cleanup-worker.ts';
import { recordWorkerStarted } from '../../../../src/storage/repositories/work-started-sessions-worker.ts';
import { runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const ref = { adapter: 'hyperneo', id: 'worker' };
function setup() {
  const db = new Database(':memory:');
  runMigrations(db, () => {});
  const todos = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  todos.openMatter({
    id: 'ask',
    sessionId: 'neo',
    projectId: null,
    originMessageId: null,
    title: 'Cleanup',
    request: 'Cleanup',
    createdAt: 1,
  });
  const bind = (id: string, target: NeoDriverTarget, done = true, recorded = true) => {
    const todo = todos.addTodo(
      id,
      'ask',
      { title: id, doneWhen: 'Done', instruction: null, named: null, check: null },
      1
    );
    sessions.create(id, target);
    if (recorded)
      db.prepare('UPDATE neo_todo_sessions SET ref = ? WHERE todo_id = ?').run(
        JSON.stringify(ref),
        id
      );
    if (done) todos.updateTodo(todo, { state: 'done', finishedAt: 2 }, 2);
  };
  const owners = (refs?: (typeof ref)[]) =>
    workCleanupReads.run(
      db,
      {
        method: 'owners',
        args: refs ? [refs] : [],
      },
      new ChangeRecorder()
    );
  return { db, bind, owners };
}

describe('owners', () => {
  test('confirmed worktree removal excludes every binding and its session fallback', () => {
    const { db, bind, owners } = setup();
    try {
      bind('owned', { verb: 'start', adapter: 'hyperneo' });
      bind('older', { verb: 'start', adapter: 'hyperneo' });
      db.prepare(`INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata,worktree_path)
        VALUES ('worker','Worker','/work','now','now','archived','{}','{}','/work/tree')`).run();
      const sessions = new NeoTodoSessionRepository(db);
      sessions.recordReleased('owned', {
        ok: true,
        value: { archived: true, worktree: { removed: true } },
      });
      expect(owners()).toHaveLength(2);
      sessions.recordReleased('owned', {
        ok: true,
        value: { archived: true, worktree: { removed: true, directory: '/work/replacement' } },
      });
      expect(owners()).toHaveLength(2);
      sessions.recordReleased('owned', {
        ok: true,
        value: { archived: true, worktree: { removed: true, directory: '/work/tree' } },
      });
      expect(owners()).toEqual([]);
      sessions.recordReleased('owned', {
        ok: true,
        value: { archived: true, worktree: { removed: false } },
      });
      expect(owners()).toHaveLength(2);
      sessions.recordReleased('owned', { ok: true, value: { archived: true } });
      expect(owners()).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  test('named and non-start bindings do not grant folder ownership', () => {
    const { db, bind, owners } = setup();
    try {
      bind('named', { verb: 'start', adapter: 'hyperneo', name: 'human' });
      bind('sent', { verb: 'send', ref });
      expect(owners()).toEqual([]);
    } finally {
      db.close();
    }
  });

  test.each(['codex-desktop', 'claude-desktop'])(
    'a removal receipt only excludes the recorded %s checkout',
    (adapter) => {
      const { db, bind, owners } = setup();
      try {
        const worker = { adapter, id: 'desktop-worker' };
        bind('owned', { verb: 'start', adapter }, true, false);
        const sessions = new NeoTodoSessionRepository(db);
        sessions.recordRef('owned', worker);
        const released = (directory: string) =>
          sessions.recordReleased('owned', {
            ok: true,
            value: { archived: true, worktree: { removed: true, directory } },
          });
        released('/work/previous');
        expect(owners()).toMatchObject([{ ref: worker }]);
        recordWorkerStarted(db, worker, {
          startedBy: 'neo',
          machine: hostname(),
          folder: '/work/source',
          checkout: '/work/replacement',
          harness: adapter,
        });
        expect(owners()).toMatchObject([{ ref: worker }]);
        released('/work/replacement');
        expect(owners()).toEqual([]);
      } finally {
        db.close();
      }
    }
  );

  test('a live non-start binding keeps an owned worker, including an unrecorded target ref', () => {
    const { db, bind, owners } = setup();
    try {
      bind('owned', { verb: 'start', adapter: 'hyperneo' });
      bind('live', { verb: 'send', ref }, false, false);
      expect(owners()).toMatchObject([{ todoId: 'owned', owner: { boundToLiveTodo: true } }]);
    } finally {
      db.close();
    }
  });

  test('a worker kept for reuse keeps its folder until the worker is released', () => {
    const { db, bind, owners } = setup();
    try {
      bind('owned', { verb: 'start', adapter: 'hyperneo' });
      const sessions = new NeoTodoSessionRepository(db);
      expect(owners()).toMatchObject([{ todoId: 'owned', owner: { boundToLiveTodo: false } }]);
      sessions.recordReleaseKept('owned', { kept: 'kept_for_reuse' });
      expect(owners()).toMatchObject([{ todoId: 'owned', owner: { boundToLiveTodo: true } }]);
      sessions.recordReleased('owned', { ok: true, value: { archived: true } });
      expect(owners()).toMatchObject([{ todoId: 'owned', owner: { boundToLiveTodo: false } }]);
    } finally {
      db.close();
    }
  });

  test('a focused owner refresh excludes unrelated workers and deduplicates the session row', () => {
    const { db, bind, owners } = setup();
    try {
      bind('owned', { verb: 'start', adapter: 'hyperneo' });
      db.prepare(`INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata,worktree_path)
        VALUES ('worker','Worker','/work','now','now','archived','{}','{}','/work/tree')`).run();
      expect(owners([ref])).toHaveLength(1);
      expect(owners([{ adapter: 'hyperneo', id: 'unrelated' }])).toEqual([]);
      expect(owners([])).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('an ended session that is not archived stays a live owner', () => {
    const { db, owners } = setup();
    try {
      db.prepare(`INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata,worktree_path)
        VALUES ('worker','Worker','/work','now','now','ended','{}','{}','/work/tree')`).run();
      expect(owners()).toEqual([
        expect.objectContaining({ ref, owner: { kind: 'session', archived: false } }),
      ]);
    } finally {
      db.close();
    }
  });
});
