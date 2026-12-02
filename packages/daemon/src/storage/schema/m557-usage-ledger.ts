import type { Database } from '../sqlite-compat.ts';

export function runMigration557(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS usage_calls (
    key TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    session_id TEXT NOT NULL,
    at TEXT NOT NULL,
    model TEXT,
    uncached_input INTEGER NOT NULL,
    cache_write INTEGER,
    cache_read INTEGER,
    output INTEGER NOT NULL,
    reasoning INTEGER,
    context_tokens INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_usage_calls_at ON usage_calls(at);
  CREATE INDEX IF NOT EXISTS idx_usage_calls_session ON usage_calls(source, session_id);
  CREATE TABLE IF NOT EXISTS usage_compactions (
    source TEXT NOT NULL,
    session_id TEXT NOT NULL,
    at TEXT NOT NULL,
    trigger TEXT,
    pre_tokens INTEGER,
    PRIMARY KEY (source, session_id, at)
  );
  CREATE TABLE IF NOT EXISTS usage_cursors (
    source TEXT NOT NULL,
    path TEXT NOT NULL,
    offset INTEGER NOT NULL,
    state TEXT NOT NULL,
    PRIMARY KEY (source, path)
  );`);
}
