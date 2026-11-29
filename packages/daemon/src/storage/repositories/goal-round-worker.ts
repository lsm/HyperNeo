import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';

export type GoalRoundOutcome = 'step' | 'ask' | 'wait' | 'complete' | 'none';

export interface GoalRound {
  id: string;
  goalId: string;
  number: number;
  sessionId: string | null;
  startedAt: number;
  endedAt: number | null;
  observedRevision: number;
  eventCursor: number;
  outcome: GoalRoundOutcome | null;
  note: string;
}

export interface GoalEvent {
  goalId: string;
  seq: number;
  at: number;
  kind: string;
  by: string;
  detail: Record<string, unknown>;
}

const ROUND = `SELECT id, goal_id AS goalId, number, session_id AS sessionId, started_at AS startedAt,
  ended_at AS endedAt, observed_revision AS observedRevision, event_cursor AS eventCursor, outcome,
  note FROM goal_rounds`;

export function appendGoalEvent(db: Database, event: Omit<GoalEvent, 'seq'>): void {
  db.prepare(
    `INSERT INTO goal_events (goal_id, seq, at, kind, by, detail)
     SELECT ?1, COALESCE(MAX(seq), 0) + 1, ?2, ?3, ?4, ?5 FROM goal_events WHERE goal_id = ?1`
  ).run(event.goalId, event.at, event.kind, event.by, JSON.stringify(event.detail));
}

export class GoalRoundRows {
  constructor(private readonly db: Database) {}

  get(id: string): GoalRound | null {
    return (this.db.prepare(`${ROUND} WHERE id = ?`).get(id) as GoalRound | null) ?? null;
  }

  before(goalId: string, number: number, limit: number): GoalRound[] {
    return this.db
      .prepare(`${ROUND} WHERE goal_id = ? AND number < ? ORDER BY number DESC LIMIT ?`)
      .all(goalId, number, limit) as GoalRound[];
  }

  eventsAfter(goalId: string, seq: number, at = 0): GoalEvent[] {
    return (
      this.db
        .prepare(
          `SELECT goal_id AS goalId, seq, at, kind, by, detail FROM goal_events
           WHERE goal_id = ? AND seq > ? AND at > ? ORDER BY seq`
        )
        .all(goalId, seq, at) as (Omit<GoalEvent, 'detail'> & { detail: string })[]
    ).map((event) => ({ ...event, detail: JSON.parse(event.detail) }));
  }
}

export const goalRoundReads = defineRepositoryOp('goal_rounds.read', 'read', GoalRoundRows, [
  'get',
  'before',
  'eventsAfter',
]);
