import type { Database } from '../../src/storage/sqlite-compat.ts';

export function insertGoalRow(db: Database, ownerSessionId: string, title: string, at: number) {
  const id = crypto.randomUUID();
  db.prepare(
    'INSERT INTO neo_goals (id, owner_session_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
  ).run(id, ownerSessionId, title, at, at);
  return { id, title };
}

export function insertGoalJournalRow(
  db: Database,
  row: {
    goalId: string;
    sessionId?: string | null;
    runId?: string | null;
    done: string;
    effect: string;
    evidence?: unknown[];
    worked: string;
    failed?: string | null;
    createdAt: number;
  }
): { id: string; effect: string } {
  const id = crypto.randomUUID();
  db.prepare(
    `INSERT INTO goal_journal (id, goal_id, run_id, session_id, done, effect, evidence, worked, failed, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    row.goalId,
    row.runId ?? null,
    row.sessionId ?? null,
    row.done,
    row.effect,
    JSON.stringify(row.evidence ?? []),
    row.worked,
    row.failed ?? null,
    row.createdAt
  );
  return { id, effect: row.effect };
}
