import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { ReactiveDatabase } from '../reactive-database.ts';
import type { Database as BunDatabase } from '../sqlite-compat.ts';

export interface WorkSessionRow {
  adapter: string;
  id: string;
  name: string;
  status: string;
  archived?: boolean;
  lastActivityAt: number;
}

export function readWorkSession(
  db: BunDatabase,
  adapter: string,
  id: string
): Omit<WorkSessionRow, 'adapter'> | null {
  const row = db
    .prepare(
      `SELECT id, name, status, archived, last_activity_at AS lastActivityAt
       FROM work_sessions WHERE adapter = ? AND id = ?`
    )
    .get(adapter, id) as
    | (Omit<WorkSessionRow, 'adapter' | 'archived'> & { archived: number })
    | null;
  return row ? { ...row, archived: row.archived === 1 } : null;
}

export function readArchivedWorkSessionIds(db: BunDatabase, adapter: string): ReadonlySet<string> {
  const rows = db
    .prepare<{ id: string }>('SELECT id FROM work_sessions WHERE adapter = ? AND archived = 1')
    .all(adapter);
  return new Set(rows.map(({ id }) => id));
}

class WorkSessionRepository {
  constructor(
    private readonly db: BunDatabase,
    private readonly reactiveDb?: ReactiveDatabase
  ) {}

  saveSessions(rows: readonly WorkSessionRow[], now: number, archiveOnly = false): number {
    const { changes } = this.db
      .prepare(
        `WITH base AS (SELECT COALESCE(MAX(change_seq), 0) AS seq FROM work_sessions)
         INSERT INTO work_sessions
           (adapter, id, name, status, archived, last_activity_at, updated_at, change_seq)
         SELECT value ->> 'adapter', value ->> 'id', value ->> 'name', value ->> 'status',
           COALESCE(value ->> 'archived', 0), value ->> 'lastActivityAt', ?2, base.seq + key + 1
         FROM json_each(?1), base WHERE true
         ON CONFLICT (adapter, id) DO UPDATE SET
           name = CASE WHEN ?3 THEN work_sessions.name ELSE excluded.name END,
           status = CASE WHEN ?3 THEN work_sessions.status ELSE excluded.status END,
           last_activity_at = CASE WHEN ?3 THEN work_sessions.last_activity_at ELSE excluded.last_activity_at END,
           archived = excluded.archived, updated_at = excluded.updated_at,
           change_seq = excluded.change_seq
         WHERE archived != excluded.archived
           OR (NOT ?3 AND (name != excluded.name OR status != excluded.status
             OR last_activity_at != excluded.last_activity_at))`
      )
      .run(JSON.stringify(rows), now, Number(archiveOnly));
    if (changes > 0) this.reactiveDb?.notifyChange('work_sessions');
    return changes;
  }

  setArchiveState(row: WorkSessionRow & { archived: boolean }, now: number): number {
    return this.saveSessions([row], now, true);
  }

  stopOrphans(adapters: readonly string[], before: number, now: number): number {
    const { changes } = this.db
      .prepare(
        `WITH base AS (SELECT COALESCE(MAX(change_seq), 0) AS seq FROM work_sessions),
           orphans AS (
             SELECT adapter, id, ROW_NUMBER() OVER (ORDER BY adapter, id) AS n FROM work_sessions
             WHERE status = 'running' AND updated_at < ?2
               AND adapter IN (SELECT value FROM json_each(?1))
           )
         UPDATE work_sessions SET status = 'stopped', updated_at = ?3,
           change_seq = (SELECT seq FROM base) + orphans.n
         FROM orphans
         WHERE work_sessions.adapter = orphans.adapter AND work_sessions.id = orphans.id`
      )
      .run(JSON.stringify(adapters), before, now);
    if (changes > 0) this.reactiveDb?.notifyChange('work_sessions');
    return changes;
  }
}

export const workSessionWrites = defineRepositoryOp(
  'workSessions.write',
  'write',
  WorkSessionRepository,
  ['saveSessions', 'setArchiveState', 'stopOrphans']
);
