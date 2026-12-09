import { describe, expect, it } from 'vitest';
import { runMigration461 } from '../../../../../src/storage/schema/m461-neo-card-search-fts.ts';
import { runMigration462 } from '../../../../../src/storage/schema/m462-trigram-fts.ts';
import { runMigration564 } from '../../../../../src/storage/schema/m564-standalone-questions.ts';
import { Database } from '../../../../../src/storage/sqlite-compat.ts';

describe('runMigration564', () => {
  it('keeps existing card references and an answer in the search index across upgrade and retry', () => {
    const db = new Database(':memory:');
    try {
      db.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE neo_asks (
          id TEXT PRIMARY KEY, title TEXT, request TEXT, outcome TEXT, updated_at INTEGER
        );
        CREATE TABLE neo_questions (
          id TEXT PRIMARY KEY, ask_id TEXT NOT NULL REFERENCES neo_asks(id) ON DELETE CASCADE,
          text TEXT, answer TEXT, answered_at INTEGER, created_at INTEGER, todo_id TEXT,
          todos TEXT NOT NULL DEFAULT '[]'
        );
        CREATE TABLE neo_todos (
          id TEXT PRIMARY KEY, ask_id TEXT, title TEXT, state TEXT, report TEXT, evidence TEXT,
          next_action TEXT, updated_at INTEGER, approval_question_id TEXT REFERENCES neo_questions(id)
        );
        CREATE INDEX idx_neo_questions_ask ON neo_questions(ask_id);
      `);
      runMigration461(db);
      runMigration462(db);
      db.exec(`
        INSERT INTO neo_asks VALUES ('ask', 'Title', 'Request', NULL, 1);
        INSERT INTO neo_questions (rowid, id, ask_id, text, answer, answered_at, created_at)
        VALUES (42, 'card', 'ask', 'Approve?', '"Ready for shipping"', 2, 1);
        INSERT INTO neo_todos (id, ask_id, title, updated_at, approval_question_id)
        VALUES ('step', 'ask', 'Step', 1, 'card');
      `);

      runMigration564(db);
      runMigration564(db);

      expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(db.prepare('SELECT rowid, ask_id, session_id FROM neo_questions').get()).toEqual({
        rowid: 42,
        ask_id: 'ask',
        session_id: null,
      });
      expect(db.prepare('SELECT approval_question_id FROM neo_todos').get()).toEqual({
        approval_question_id: 'card',
      });
      const hits = db.prepare(`
        SELECT c.entity_id FROM neo_card_search_fts f
        JOIN neo_card_search_content c ON c.id = f.rowid
        WHERE neo_card_search_fts MATCH ?
      `);
      expect(hits.all('shipping')).toEqual([{ entity_id: 'card' }]);
      db.exec("UPDATE neo_questions SET answer = '\"Ready for delivery\"' WHERE id = 'card'");
      expect(hits.all('shipping')).toEqual([]);
      expect(hits.all('delivery')).toEqual([{ entity_id: 'card' }]);
      expect(
        db
          .prepare(
            "SELECT name FROM pragma_index_list('neo_questions') WHERE name = 'idx_neo_questions_ask'"
          )
          .get()
      ).toEqual({ name: 'idx_neo_questions_ask' });
    } finally {
      db.close();
    }
  });
});
