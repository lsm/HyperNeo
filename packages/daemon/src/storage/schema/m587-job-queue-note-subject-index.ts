import superpipe, { type PipelineAPI } from 'superpipe';
import type { Database } from '../sqlite-compat.ts';

export const runMigration587 = (
  superpipe({})('database.migrate.job-queue-note-subject-index') as PipelineAPI
)
  .input(['db'])
  .pipe(
    (db: Database) => {
      if (
        !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'job_queue'").get()
      )
        return true;
      db.exec(`CREATE INDEX IF NOT EXISTS idx_job_queue_note_subject_lookup
        ON job_queue(json_extract(payload, '$.neoAttention.subject.id'), queue, created_at DESC)
        WHERE json_extract(payload, '$.neoAttention.subject.id') IS NOT NULL`);
      return true;
    },
    'db',
    'done'
  )
  .end('done') as (db: Database) => boolean;
