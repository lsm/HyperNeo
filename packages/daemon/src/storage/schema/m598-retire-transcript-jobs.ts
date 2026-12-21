import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration598 = (
  superpipe({})('database.migrate.retire-transcript-jobs') as PipelineAPI
)
  .input('db')
  .pipe((db: Database) => {
    if (
      !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'job_queue'").get()
    )
      return;
    db.exec(`
      DELETE FROM job_queue
      WHERE queue IN ('work.feed.claude', 'work.feed.codex', 'usage.ingest')
        AND status IN ('pending', 'processing')
    `);
  }, 'db')
  .end() as (db: Database) => void;
