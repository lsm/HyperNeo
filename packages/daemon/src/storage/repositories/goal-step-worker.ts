import { REFUSED_STEP } from '../../lib/goals/goal-round-admit.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { ReactiveDatabase } from '../reactive-database.ts';
import type { Database } from '../sqlite-compat.ts';
import { markGoalActivity } from './activity-marks-worker.ts';
import { appendGoalEvent, insertGoalQuestion, queueGoalPlace } from './goal-round-worker.ts';

export type GoalStepOutcome = 'done' | 'failed' | 'dropped';

export type FiledGoalStepHandoff = { outcome: 'done' | 'failed'; handoff: string };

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

export type GoalStepReopen = {
  step: GoalStepStatus & Pick<GoalStep, 'id' | 'goalId'>;
  filed: FiledGoalStepHandoff | null;
  revision: number;
};

const SELECT = `SELECT id, goal_id AS goalId, round_id AS roundId, title, done_when AS doneWhen,
  instruction, plan, sink_ref AS sinkRef, status, working, note, outcome, handoff,
  report_revision AS reportRevision, created_at AS createdAt, settled_at AS settledAt FROM goal_steps`;

const WORKER_SESSION = `SELECT json_extract(s.ref, '$.id') FROM neo_todo_sessions s
  JOIN neo_todos t ON t.id = s.todo_id WHERE t.id = goal_steps.sink_ref
  AND t.state = 'doing' AND json_extract(s.ref, '$.adapter') = 'hyperneo'
  AND json_extract(s.ref, '$.daemon') IS NULL`;

type Row = Omit<GoalStep, 'working' | 'plan'> & { working: number; plan: number };

const toStep = (row: Row): GoalStep => ({
  ...row,
  working: row.working === 1,
  plan: row.plan === 1,
});

export class GoalStepRows {
  constructor(
    private readonly db: Database,
    private readonly changes?: Pick<ReactiveDatabase, 'notifyChange'>
  ) {}

  private markChanged(goalId: string, at?: number): void {
    markGoalActivity(this.db, goalId, at);
    this.changes?.notifyChange('activity_marks');
  }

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

  mandateChanged(id: string): boolean {
    return !!this.db
      .prepare(
        `SELECT 1 FROM goal_steps s JOIN goal_rounds r ON r.id = s.round_id
       JOIN goal_events e ON e.goal_id = r.goal_id AND e.seq > r.event_cursor
       WHERE s.id = ? AND e.kind = 'edit'
       AND COALESCE(json_extract(e.detail, '$.revision') > r.observed_revision, e.at >= s.created_at)
       AND (
         json_type(e.detail, '$.mandateRef') IS NOT NULL OR
         json_type(e.detail, '$.mandateRev') IS NOT NULL OR
         json_type(e.detail, '$.doneTest') IS NOT NULL
       ) LIMIT 1`
      )
      .get(id);
  }

  listForGoal(goalId: string): GoalStep[] {
    return (
      this.db.prepare(`${SELECT} WHERE goal_id = ? ORDER BY created_at, rowid`).all(goalId) as Row[]
    ).map(toStep);
  }

  handoffWorker(id: string): string | null {
    const row = this.db
      .prepare(`SELECT (${WORKER_SESSION}) AS session FROM goal_steps WHERE id = ?`)
      .get(id) as { session: string | null } | null;
    return row?.session ?? null;
  }

  filedHandoff(id: string, todoId: string | null = null): FiledGoalStepHandoff | null {
    const row = this.db
      .prepare(
        `SELECT filed_handoff FROM goal_steps WHERE id = ?1
         AND (?2 IS NULL OR (sink_ref = ?2 AND status = 'open'))`
      )
      .get(id, todoId) as { filed_handoff: string | null } | null;
    return row?.filed_handoff ? JSON.parse(row.filed_handoff) : null;
  }

  fileHandoff(id: string, worker: string, handoff: FiledGoalStepHandoff): boolean {
    const row = this.db
      .prepare(
        `UPDATE goal_steps SET filed_handoff = ? WHERE id = ? AND status = 'open'
         AND (${WORKER_SESSION}) = ? RETURNING goal_id AS goalId`
      )
      .get(JSON.stringify(handoff), id, worker) as { goalId: string } | null;
    if (!row) return false;
    this.markChanged(row.goalId);
    return true;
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
    if ('ref' in receipt) {
      const updated = this.db
        .prepare(
          `UPDATE goal_steps SET sink_ref = ?, note = '' ${pending} RETURNING goal_id AS goalId`
        )
        .get(receipt.ref, id) as { goalId: string } | null;
      if (updated) this.markChanged(updated.goalId, now);
    } else if ('held' in receipt) {
      const updated = this.db
        .prepare(
          `UPDATE goal_steps SET note = ?, working = 0 ${pending} RETURNING goal_id AS goalId`
        )
        .get(receipt.held, id) as { goalId: string } | null;
      if (updated) this.markChanged(updated.goalId, now);
    } else {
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
          id: `${REFUSED_STEP}${id}`,
          goalId: step.goalId,
          text: `The sink refused step "${step.title}": ${receipt.reason}`,
          askedAt: now,
        });
        this.changes?.notifyChange('activity_marks');
      }
    }
    return this.get(id);
  }

  restoreReopen({ step, filed, revision }: GoalStepReopen): boolean {
    const restored = this.db
      .prepare(
        `UPDATE goal_steps SET status = ?, working = ?, note = ?, outcome = ?, handoff = ?,
       settled_at = ?, filed_handoff = COALESCE(filed_handoff, ?) WHERE id = ? AND report_revision = ?`
      )
      .run(
        step.status,
        Number(step.working),
        step.note,
        step.outcome,
        step.handoff,
        step.settledAt,
        filed ? JSON.stringify(filed) : null,
        step.id,
        revision
      );
    if (restored.changes) {
      queueGoalPlace(this.db, step.goalId, Date.now());
      this.changes?.notifyChange('activity_marks');
    }
    return restored.changes > 0;
  }

  saveStatus(id: string, status: GoalStepStatus, by: string): GoalStep | null {
    const result = this.db
      .prepare(
        `UPDATE goal_steps SET status = ?, working = ?, note = ?, outcome = ?, handoff = ?,
           report_revision = ?, settled_at = ?,
           filed_handoff = CASE WHEN status = 'settled' AND ? = 'open' THEN NULL ELSE filed_handoff END
           WHERE id = ? AND report_revision < ?`
      )
      .run(
        status.status,
        status.working ? 1 : 0,
        status.note,
        status.outcome,
        status.handoff,
        status.reportRevision,
        status.settledAt,
        status.status,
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
    else markGoalActivity(this.db, step.goalId);
    this.changes?.notifyChange('activity_marks');
    return step;
  }
}

export const goalStepReads = defineRepositoryOp('goal_steps.read', 'read', GoalStepRows, [
  'get',
  'listForGoal',
  'handoffWorker',
  'filedHandoff',
]);
export const goalStepWrites = defineRepositoryOp('goal_steps.write', 'write', GoalStepRows, [
  'create',
  'saveStatus',
  'fileHandoff',
  'applyReceipt',
]);
