import type { Database } from '../sqlite-compat.ts';

export function runMigration551(db: Database): void {
  if (
    !db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_schedules'")
      .get()
  )
    return;
  db.prepare(
    `UPDATE session_schedules SET status = 'done', pending_job_id = NULL, next_run_at = NULL,
       updated_at = ? WHERE source_kind IN ('goal', 'goal_review') AND status = 'active'`
  ).run(Date.now());
}
