import { describe, expect, it } from 'vitest';
import { createTables, runMigrations } from '../../../../../src/storage/schema/index.ts';
import { Database } from '../../../../../src/storage/sqlite-compat.ts';

describe('matter table migration', () => {
  it('keeps matter relationships and search projection on a migrated database', () => {
    const db = new Database(':memory:');
    try {
      db.exec('PRAGMA foreign_keys = ON');
      createTables(db);
      runMigrations(db, () => {});
      runMigrations(db, () => {});
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('neo_asks', 'neo_matters')"
          )
          .all()
      ).toEqual([{ name: 'neo_matters' }]);
      db.exec(`
        INSERT INTO neo_matters(id, session_id, title, request, created_at, updated_at)
        VALUES ('matter', 'neo:fixture', 'Orchard plans', 'Plant a tree', 1, 1);
        INSERT INTO neo_todos(id, matter_id, position, title, done_when, created_at, updated_at)
        VALUES ('todo', 'matter', 0, 'Make a plan', 'Plan ready', 1, 1);
        INSERT INTO neo_questions(id, matter_id, text, kind, created_at)
        VALUES ('question', 'matter', 'Where?', 'reply', 1);
      `);
      expect(
        db.prepare("SELECT matter_id FROM neo_card_search_content WHERE source = 'question'").all()
      ).toEqual([{ matter_id: 'matter' }]);
      const hits = db.prepare(`
        SELECT c.entity_id FROM neo_card_search_fts
        JOIN neo_card_search_content c ON c.id = neo_card_search_fts.rowid
        WHERE neo_card_search_fts MATCH ? AND c.source = 'ask'
      `);
      expect(hits.all('orchard')).toEqual([{ entity_id: 'matter' }]);
      db.exec("UPDATE neo_matters SET title = 'Garden plans' WHERE id = 'matter'");
      expect(hits.all('orchard')).toEqual([]);
      expect(hits.all('garden')).toEqual([{ entity_id: 'matter' }]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      db.exec("DELETE FROM neo_matters WHERE id = 'matter'");
      expect(hits.all('garden')).toEqual([]);
      expect(db.prepare('SELECT id FROM neo_todos').all()).toEqual([]);
      expect(db.prepare('SELECT id FROM neo_questions').all()).toEqual([]);
    } finally {
      db.close();
    }
  });
});
