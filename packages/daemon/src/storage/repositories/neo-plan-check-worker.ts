import type { NeoPlanCheck, NeoTodoCheck } from '@hyperneo/shared/types/neo-ask';
import type { WorkRef } from '../../lib/drivers/types.ts';
import { neoGoalStepId } from '../../lib/neo/goal-sink.ts';
import {
  matchesPlanSubject,
  samePlanSteps,
  type PlanCheckScope,
} from '../../lib/neo/todo-follow-up.ts';
import { parseAddress } from '../../lib/mailbox/address.ts';
import type { NeoRemaining, NeoRemainingReport } from '../../lib/neo/todo-remaining.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { GoalStepRows } from './goal-step-worker.ts';
import { NeoAskTodoRepository } from './neo-ask-todo-repository.ts';
import { readTodoRoles } from './work-started-sessions-worker.ts';
import { WorkDeliveryInputRepository } from './work-delivery-input-repository.ts';

class NeoPlanCheckWorker {
  constructor(private readonly db: Database) {}

  checkScope(ref: WorkRef, sessionId: string): PlanCheckScope {
    const input = new WorkDeliveryInputRepository(this.db)
      .list(ref)
      .findLast(({ target, originSessionId }) => {
        const origin = parseAddress(originSessionId);
        return (
          target.verb === 'start' &&
          target.planStepIds &&
          origin?.kind === 'session' &&
          origin.sessionId === sessionId
        );
      });
    if (!input?.todoId || input.target.verb !== 'start' || !input.target.planStepIds)
      return { delivery: null, todo: null, doer: null };
    const store = new NeoAskTodoRepository(this.db);
    const todo = store.getCheckable(input.todoId);
    return {
      delivery: {
        todoId: input.todoId,
        model: input.outcome && 'ref' in input.outcome ? (input.outcome.model ?? null) : null,
        stepIds: input.target.planStepIds,
        subject: input.target.planSubject,
      },
      todo: todo && { projectId: store.getMatter(todo.askId)?.projectId ?? null },
      doer: todo && this.doer(todo.id),
    };
  }

  doer(todoId: string): { ref: WorkRef; model?: string | null } | null {
    const local = readTodoRoles(this.db, todoId).find(({ role }) => role === 'do');
    const remote = new WorkDeliveryInputRepository(this.db)
      .list(todoId)
      .findLast(
        ({ target, outcome, observedAt }) =>
          target.verb === 'start' &&
          target.role === 'do' &&
          outcome &&
          'ref' in outcome &&
          outcome.ref.daemon &&
          (observedAt ?? 0) >= (local?.at ?? 0)
      )?.outcome;
    if (remote && 'ref' in remote) return { ref: remote.ref, model: remote.model };
    return local ? { ref: { id: local.id, adapter: local.adapter }, model: local.model } : null;
  }

  remaining(todoId: string) {
    const row = this.db
      .prepare(`SELECT t.remaining_json AS json, t.check_json AS checkJson, i.outcome FROM neo_todos t
        LEFT JOIN work_delivery_inputs i ON i.id = json_extract(t.remaining_json, '$.asked.input')
        WHERE t.id = ?`)
      .get(todoId) as {
      json: string | null;
      checkJson: string | null;
      outcome: string | null;
    } | null;
    if (!row) return null;
    const outcome = row.outcome ? (JSON.parse(row.outcome) as { failure?: string }) : null;
    const check: NeoTodoCheck | null = row.checkJson ? JSON.parse(row.checkJson) : null;
    const stepId = neoGoalStepId({ check });
    const handoff = stepId ? new GoalStepRows(this.db).filedHandoff(stepId, todoId) : null;
    return {
      ...(handoff?.outcome === 'done' ? { confirmed: true } : {}),
      remaining: row.json ? (JSON.parse(row.json) as NeoRemaining) : null,
      doer: this.doer(todoId)?.ref ?? null,
      input: outcome && { failure: outcome.failure ?? null },
    };
  }

  recordAsked(todoId: string, asked: Extract<NeoRemaining, { asked?: unknown }>['asked']): void {
    this.db
      .prepare(`UPDATE neo_todos SET remaining_json = CASE WHEN ?1 IS NULL
          THEN json_remove(remaining_json, '$.asked')
          ELSE json_set(COALESCE(remaining_json, '{}'), '$.asked', json(?1)) END
        WHERE id = ?2 AND json_extract(COALESCE(remaining_json, '{}'), '$.legacy') IS NULL`)
      .run(asked ? JSON.stringify(asked) : null, todoId);
  }

  recordRemaining(todoId: string, report: NeoRemainingReport): boolean {
    return (
      this.db
        .prepare(`UPDATE neo_todos
          SET remaining_json = json_set(COALESCE(remaining_json, '{}'), '$.report', json(?))
          WHERE id = ? AND json_extract(COALESCE(remaining_json, '{}'), '$.legacy') IS NULL`)
        .run(JSON.stringify(report), todoId).changes === 1
    );
  }

  record(todoId: string, check: Exclude<NeoPlanCheck, { legacy: true }>): boolean {
    return this.db.transaction(() => {
      const store = new NeoAskTodoRepository(this.db);
      const todo = store.getCheckable(todoId);
      if (!todo || !check.stepIds.length) return false;
      const { steps, subject } = store.planFacts(todo);
      if (
        !samePlanSteps(check.stepIds, steps) ||
        (check.subject && !matchesPlanSubject(check.subject, subject))
      )
        return false;
      return (
        this.db
          .prepare('UPDATE neo_todos SET plan_check_json = ? WHERE id = ?')
          .run(JSON.stringify(check), todoId).changes === 1
      );
    })();
  }
}

export const neoPlanCheckReads = defineRepositoryOp(
  'neo.planCheckReads',
  'read',
  NeoPlanCheckWorker,
  ['checkScope', 'remaining']
);
export const neoPlanCheckWrites = defineRepositoryOp(
  'neo.planCheckWrites',
  'write',
  NeoPlanCheckWorker,
  ['record', 'recordRemaining', 'recordAsked']
);
