import type { GoalJournalEvidence } from '@hyperneo/shared/types/session-goal';
import type { Database } from '../../src/storage/sqlite-compat.ts';

export function insertGoalJournalRow(
  db: Database,
  row: {
    goalId: string;
    sessionId?: string | null;
    runId?: string | null;
    done: string;
    effect: string;
    evidence?: GoalJournalEvidence[];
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
