import type { Database } from '../sqlite-compat.ts';

export function runMigration546(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS goal_rounds (
    id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES neo_goals(id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    session_id TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    observed_revision INTEGER NOT NULL,
    event_cursor INTEGER NOT NULL,
    outcome TEXT CHECK(outcome IN ('step', 'ask', 'wait', 'complete', 'none')),
    note TEXT NOT NULL DEFAULT '',
    UNIQUE(goal_id, number)
  );
  CREATE TABLE IF NOT EXISTS goal_events (
    goal_id TEXT NOT NULL REFERENCES neo_goals(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    by TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY(goal_id, seq)
  )`);
}
