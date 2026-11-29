import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { appendGoalEvent } from './goal-round-worker.ts';

export type GoalStepOutcome = 'done' | 'failed' | 'dropped';

export interface GoalStep {
  id: string;
  goalId: string;
  roundId: string | null;
  title: string;
  doneWhen: string;
  instruction: string;
  sinkRef: string | null;
  status: 'open' | 'settled';
  working: boolean;
  note: string;
  outcome: GoalStepOutcome | null;
  handoff: string | null;
  reportRevision: number;
  createdAt: number;
  settledAt: number | null;
}

export type GoalStepStatus = Pick<
  GoalStep,
  'status' | 'working' | 'note' | 'outcome' | 'handoff' | 'reportRevision' | 'settledAt'
>;

const SELECT = `SELECT id, goal_id AS goalId, round_id AS roundId, title, done_when AS doneWhen,
  instruction, sink_ref AS sinkRef, status, working, note, outcome, handoff,
  report_revision AS reportRevision, created_at AS createdAt, settled_at AS settledAt FROM goal_steps`;

type Row = Omit<GoalStep, 'working'> & { working: number };

const toStep = (row: Row): GoalStep => ({ ...row, working: row.working === 1 });

export class GoalStepRows {
  constructor(private readonly db: Database) {}

  create(
    step: Pick<GoalStep, 'id' | 'goalId' | 'title' | 'doneWhen' | 'instruction' | 'createdAt'> &
      Partial<Pick<GoalStep, 'roundId'>>
  ): GoalStep {
    this.db
      .prepare(
        `INSERT INTO goal_steps (id, goal_id, round_id, title, done_when, instruction, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        step.id,
        step.goalId,
        step.roundId ?? null,
        step.title,
        step.doneWhen,
        step.instruction,
        step.createdAt
      );
    return this.get(step.id)!;
  }

  get(id: string): GoalStep | null {
    const row = this.db.prepare(`${SELECT} WHERE id = ?`).get(id) as Row | null;
    return row ? toStep(row) : null;
  }

  listForGoal(goalId: string): GoalStep[] {
    return (
      this.db.prepare(`${SELECT} WHERE goal_id = ? ORDER BY created_at, id`).all(goalId) as Row[]
    ).map(toStep);
  }

  saveStatus(id: string, status: GoalStepStatus, by: string): GoalStep | null {
    const result = this.db
      .prepare(
        `UPDATE goal_steps SET status = ?, working = ?, note = ?, outcome = ?, handoff = ?,
           report_revision = ?, settled_at = ? WHERE id = ? AND report_revision < ?`
      )
      .run(
        status.status,
        status.working ? 1 : 0,
        status.note,
        status.outcome,
        status.handoff,
        status.reportRevision,
        status.settledAt,
        id,
        status.reportRevision
      );
    if (!result.changes) return null;
    const step = this.get(id)!;
    if (step.outcome)
      appendGoalEvent(this.db, {
        goalId: step.goalId,
        at: step.settledAt!,
        kind: 'settle',
        by,
        detail: { stepId: id, outcome: step.outcome, handoff: step.handoff },
      });
    return step;
  }
}

export const goalStepReads = defineRepositoryOp('goal_steps.read', 'read', GoalStepRows, [
  'get',
  'listForGoal',
]);
export const goalStepWrites = defineRepositoryOp('goal_steps.write', 'write', GoalStepRows, [
  'create',
  'saveStatus',
]);
