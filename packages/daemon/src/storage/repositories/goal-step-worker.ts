import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { appendGoalEvent, insertGoalQuestion } from './goal-round-worker.ts';

export type GoalStepOutcome = 'done' | 'failed' | 'dropped';

export interface GoalStep {
  id: string;
  goalId: string;
  roundId: string | null;
  title: string;
  doneWhen: string;
  instruction: string;
  plan: boolean;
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
  instruction, plan, sink_ref AS sinkRef, status, working, note, outcome, handoff,
  report_revision AS reportRevision, created_at AS createdAt, settled_at AS settledAt FROM goal_steps`;

type Row = Omit<GoalStep, 'working' | 'plan'> & { working: number; plan: number };

const toStep = (row: Row): GoalStep => ({
  ...row,
  working: row.working === 1,
  plan: row.plan === 1,
});

export class GoalStepRows {
  constructor(private readonly db: Database) {}

  create(
    step: Pick<GoalStep, 'id' | 'goalId' | 'title' | 'doneWhen' | 'instruction' | 'createdAt'> &
      Partial<Pick<GoalStep, 'roundId' | 'plan'>>
  ): GoalStep {
    this.db
      .prepare(
        `INSERT INTO goal_steps (id, goal_id, round_id, title, done_when, instruction, plan, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        step.id,
        step.goalId,
        step.roundId ?? null,
        step.title,
        step.doneWhen,
        step.instruction,
        step.plan ? 1 : 0,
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
      this.db.prepare(`${SELECT} WHERE goal_id = ? ORDER BY created_at, rowid`).all(goalId) as Row[]
    ).map(toStep);
  }

  held(goalId: string): GoalStep[] {
    return this.listForGoal(goalId).filter(
      (step) => step.status === 'open' && !step.sinkRef && step.note !== ''
    );
  }

  applyReceipt(
    id: string,
    receipt: { ref: string } | { held: string } | { reason: string },
    now: number
  ): GoalStep | null {
    const pending = `WHERE id = ? AND status = 'open' AND sink_ref IS NULL`;
    if ('ref' in receipt)
      this.db
        .prepare(`UPDATE goal_steps SET sink_ref = ?, note = '' ${pending}`)
        .run(receipt.ref, id);
    else if ('held' in receipt)
      this.db
        .prepare(`UPDATE goal_steps SET note = ?, working = 0 ${pending}`)
        .run(receipt.held, id);
    else {
      const step = this.get(id);
      const refused = this.db
        .prepare(
          `UPDATE goal_steps SET status = 'settled', working = 0, outcome = 'failed', handoff = ?,
             settled_at = ? ${pending}`
        )
        .run(receipt.reason, now, id);
      if (step && refused.changes) {
        appendGoalEvent(this.db, {
          goalId: step.goalId,
          at: now,
          kind: 'settle',
          by: 'goals',
          detail: { stepId: id, outcome: 'failed', handoff: receipt.reason },
        });
        insertGoalQuestion(this.db, {
          id: `step-refused:${id}`,
          goalId: step.goalId,
          text: `The sink refused step "${step.title}": ${receipt.reason}`,
          askedAt: now,
        });
      }
    }
    return this.get(id);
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
  'applyReceipt',
]);
