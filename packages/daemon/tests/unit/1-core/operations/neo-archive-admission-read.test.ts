import { describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  admitSessionArchive,
  NEO_TODO_RELEASE_PRINCIPAL,
} from '../../../../src/lib/neo/session-archive-operation.ts';
import { bindGateway, DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const release = { source: 'internal', role: 'neo', principal: NEO_TODO_RELEASE_PRINCIPAL } as const;
const worker = { adapter: 'claude-code', id: 'w1' };

describe('admitSessionArchive', () => {
  test('looks up the live todo of a worker without using the calling connection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'archive-admission-'));
    const path = join(dir, 'synthetic.db');
    const db = new Database(path);
    db.exec('PRAGMA journal_mode=WAL');
    runMigrations(db, () => {});
    createTables(db);
    const reader = new Database(path);
    const gateway = new DbGateway(path, reader);
    bindGateway(db, gateway);
    try {
      const todos = new NeoAskTodoRepository(db);
      todos.openMatter({
        id: 'ask',
        projectId: null,
        sessionId: 'neo',
        originMessageId: null,
        title: 'Ask',
        request: '',
        createdAt: 1,
      });
      const todo = todos.addTodo(
        'todo',
        'ask',
        { title: 'Step', doneWhen: 'Seen', check: null, instruction: null, named: null },
        1
      );
      const sessions = new NeoTodoSessionRepository(db);
      sessions.create(todo.id, { verb: 'send', ref: worker });
      const prepare = spyOn(db, 'prepare');
      const admit = () =>
        admitSessionArchive(worker, release, { getDatabase: () => db } as never, true);
      expect(await admit()).toMatchObject({ ok: false, reason: 'live_todo' });
      const lookups = prepare.mock.calls.filter(([sql]) =>
        String(sql).includes('neo_todo_sessions')
      );
      prepare.mockRestore();
      expect(lookups).toEqual([]);
      todos.updateTodo(todo, { state: 'done', finishedAt: 2 }, 2);
      expect(await admit()).toBeNull();
    } finally {
      await gateway.close();
      reader.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
