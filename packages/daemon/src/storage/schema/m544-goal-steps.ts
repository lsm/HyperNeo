import type { Database } from '../sqlite-compat.ts';

export function runMigration544(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS goal_steps (
    id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES neo_goals(id) ON DELETE CASCADE,
    round_id TEXT,
    title TEXT NOT NULL,
    done_when TEXT NOT NULL,
    instruction TEXT NOT NULL,
    sink_ref TEXT,
    status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'settled')),
    working INTEGER NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT '',
    outcome TEXT CHECK(outcome IN ('done', 'failed', 'dropped')),
    handoff TEXT,
    report_revision INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    settled_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_goal_steps_goal ON goal_steps(goal_id, created_at)`);
}
