import { expect, test } from 'bun:test';
import { markActivity } from '../../../../src/storage/repositories/activity-marks-worker.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { runMigration606 } from '../../../../src/storage/schema/m606-drop-session-goals.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const TABLES = [
  'goal_events',
  'goal_journal',
  'goal_questions',
  'goal_rounds',
  'goal_steps',
  'neo_goals',
];

test('migration 606 drops session goals and keeps matters, proposals and Space goals', () => {
  const db = new Database(':memory:');
  try {
    runMigrations(db, () => {});
    createTables(db);
    db.exec(`PRAGMA foreign_keys = ON;
      CREATE TABLE neo_goals (id TEXT PRIMARY KEY);
      CREATE TABLE goal_rounds (id TEXT PRIMARY KEY, goal_id TEXT REFERENCES neo_goals(id) ON DELETE CASCADE);
      CREATE TABLE goal_questions (id TEXT, goal_id TEXT REFERENCES neo_goals(id) ON DELETE CASCADE,
        round_id TEXT REFERENCES goal_rounds(id) ON DELETE SET NULL);
      CREATE TABLE goal_events (goal_id TEXT REFERENCES neo_goals(id) ON DELETE CASCADE);
      CREATE TABLE goal_steps (goal_id TEXT REFERENCES neo_goals(id) ON DELETE CASCADE);
      CREATE TABLE goal_journal (goal_id TEXT REFERENCES neo_goals(id) ON DELETE CASCADE);
      ALTER TABLE neo_matters ADD COLUMN goal_id TEXT REFERENCES neo_goals(id) ON DELETE SET NULL;
      CREATE INDEX idx_neo_matters_goal ON neo_matters(goal_id);
      ALTER TABLE neo_matter_proposals ADD COLUMN goal_id TEXT;
      INSERT INTO neo_goals VALUES ('goal');
      INSERT INTO goal_rounds VALUES ('round', 'goal');
      INSERT INTO goal_questions VALUES ('asked', 'goal', 'round');
      INSERT INTO goal_events VALUES ('goal');
      INSERT INTO goal_steps VALUES ('goal');
      INSERT INTO goal_journal VALUES ('goal');
      INSERT INTO neo_matters (id, goal_id, session_id, title, request, done_when, created_at, updated_at)
        VALUES ('matter', 'goal', 'session', 'Grow', 'Request', '100 users', 1, 1);
      INSERT INTO neo_todos (id, matter_id, position, title, done_when, created_at, updated_at)
        VALUES ('todo', 'matter', 0, 'Step', 'Done', 1, 1);
      INSERT INTO neo_questions (id, matter_id, text, kind, created_at)
        VALUES ('question', 'matter', 'Start?', 'yesno', 1);
      INSERT INTO neo_matter_proposals (question_id, goal_id, title, request)
        VALUES ('question', 'goal', 'Proposed', 'Request');
      INSERT INTO spaces (id, slug, workspace_path, name, created_at, updated_at)
        VALUES ('space', 'space', '/synthetic', 'Space', 1, 1);
      INSERT INTO space_goals (id, space_id, title, created_at, updated_at)
        VALUES ('space-goal', 'space', 'Space goal', 1, 1);`);

    db.exec(`INSERT INTO activity_marks (kind, key, change_seq, at)
      VALUES ('desktop', 'worker', 1, 1), ('goal', 'older', 2, 2), ('goal', 'newest', 100, 3)`);
    const goalKeys = () =>
      db
        .prepare(
          `SELECT "table" FROM pragma_foreign_key_list('neo_matters') WHERE "from" = 'goal_id'`
        )
        .all();
    expect(goalKeys()).toEqual([{ table: 'neo_goals' }]);

    runMigration606(db);
    runMigration606(db);
    createTables(db);

    markActivity(db, { kind: 'desktop', key: 'worker', at: 4 });
    expect(
      db.prepare('SELECT kind, change_seq AS seq FROM activity_marks ORDER BY change_seq').all()
    ).toEqual([
      { kind: 'desktop', seq: 100 },
      { kind: 'desktop', seq: 101 },
    ]);

    expect(goalKeys()).toEqual([]);

    const names = db.prepare('SELECT name FROM sqlite_master').all() as { name: string }[];
    expect(names.filter(({ name }) => TABLES.includes(name))).toEqual([]);
    expect(db.prepare('SELECT id, title, done_when AS doneWhen FROM neo_matters').all()).toEqual([
      { id: 'matter', title: 'Grow', doneWhen: '100 users' },
    ]);
    expect(db.prepare('SELECT id FROM neo_todos').all()).toEqual([{ id: 'todo' }]);
    expect(db.prepare('SELECT title FROM neo_matter_proposals').all()).toEqual([
      { title: 'Proposed' },
    ]);
    expect(() => db.exec("UPDATE neo_matter_proposals SET title = 'Changed'")).toThrow(
      'immutable_matter_proposal'
    );
    expect(db.prepare('SELECT id FROM space_goals').all()).toEqual([{ id: 'space-goal' }]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    db.close();
  }
});
