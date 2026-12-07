import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration576 = (superpipe({})('database.migrate.neo-told-episodes') as PipelineAPI)
  .input(['db'])
  .pipe(
    (db: Database) =>
      db.transaction(() => {
        if (
          db.prepare("SELECT 1 FROM pragma_table_info('neo_turn_told') WHERE name = 'kind'").get()
        )
          return;
        db.exec(`
          ALTER TABLE neo_turn_told RENAME TO neo_turn_told_legacy;
          CREATE TABLE neo_turn_told (
            kind TEXT NOT NULL,
            subject_type TEXT NOT NULL,
            id TEXT NOT NULL,
            since INTEGER NOT NULL,
            times INTEGER NOT NULL,
            told_at INTEGER NOT NULL,
            PRIMARY KEY (kind, subject_type, id)
          );
          INSERT INTO neo_turn_told (kind, subject_type, id, since, times, told_at)
          SELECT 'neo.turn_list', 'step', id, since, times,
                 COALESCE((SELECT shown_at FROM neo_turn_list WHERE id = 1), since)
          FROM neo_turn_told_legacy;
          DROP TABLE neo_turn_told_legacy;
        `);
      })(),
    'db',
    'done'
  )
  .end('done') as (db: Database) => void;
