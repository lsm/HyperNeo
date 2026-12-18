import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

const scope = `(SELECT CASE
    WHEN owner IS NULL THEN 'unavailable'
    WHEN substr(owner, 1, 4) = 'neo:' THEN owner
    ELSE 'shared'
  END FROM (
    SELECT COALESCE(parent.session_id, matter.session_id, neo_questions.session_id) AS owner
    FROM (SELECT 1)
    LEFT JOIN neo_matters matter ON matter.id = neo_questions.matter_id
    LEFT JOIN neo_matters parent ON parent.id = matter.parent_id
  ))`;

function installAnswerScope(db: Database): void {
  db.transaction(() => {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('neo_questions') WHERE name = 'scope'").get())
      db.exec('ALTER TABLE neo_questions ADD COLUMN scope TEXT');

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_neo_questions_answer_scope
        ON neo_questions(scope, answered_at DESC, id DESC)
        WHERE scope IS NOT NULL AND answered_by IS NOT NULL AND answered_at IS NOT NULL;

      CREATE TRIGGER IF NOT EXISTS neo_questions_scope_insert
      AFTER INSERT ON neo_questions BEGIN
        UPDATE neo_questions SET scope = ${scope} WHERE rowid = NEW.rowid;
      END;

      CREATE TRIGGER IF NOT EXISTS neo_questions_scope_reassign
      AFTER UPDATE OF matter_id, session_id ON neo_questions
      WHEN OLD.matter_id IS NOT NEW.matter_id OR OLD.session_id IS NOT NEW.session_id
      BEGIN
        UPDATE neo_questions SET scope = ${scope} WHERE rowid = NEW.rowid;
      END;

      CREATE TRIGGER IF NOT EXISTS neo_matters_answer_scope_reassign
      AFTER UPDATE OF parent_id, session_id ON neo_matters
      WHEN OLD.parent_id IS NOT NEW.parent_id OR OLD.session_id IS NOT NEW.session_id
      BEGIN
        UPDATE neo_questions SET scope = ${scope}
        WHERE matter_id = NEW.id OR (OLD.session_id IS NOT NEW.session_id AND matter_id IN (
          SELECT id FROM neo_matters WHERE parent_id = NEW.id
        ));
      END;
    `);
  }, 'immediate')();
}

function backfillAnswerScope(db: Database): void {
  const next = db.prepare(`
    SELECT CAST(min(rowid) AS TEXT) AS first, CAST(max(rowid) AS TEXT) AS last
    FROM (
      SELECT rowid FROM neo_questions
      WHERE rowid >= CAST(? AS INTEGER) AND scope IS NULL
      ORDER BY rowid LIMIT 500
    )
  `);
  const update = db.prepare(`
    UPDATE neo_questions SET scope = ${scope}
    WHERE rowid BETWEEN CAST(? AS INTEGER) AND CAST(? AS INTEGER) AND scope IS NULL
  `);
  const fill = db.transaction((start: string) => {
    const { first, last } = next.get(start) as { first: string | null; last: string | null };
    if (first !== null) update.run(first, last);
    return last;
  }, 'immediate');
  let start: string | null = '-9223372036854775808';
  while (start !== null) start = fill(start);
}

export const runMigration593 = (superpipe({})('database.migrate.neo-answer-scope') as PipelineAPI)
  .input(['db'])
  .pipe(installAnswerScope, 'db', 'installed')
  .pipe(backfillAnswerScope, 'db', 'done')
  .end('done') as (db: Database) => void;
