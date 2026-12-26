import type { NeoPlanAttempt, NeoPlanCheck, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { WorkRef } from '../../lib/drivers/types.ts';
import {
  currentPlanAttempt,
  matchesPlanSubject,
  recordedPlanAttempt,
  type RecordedPlanCheck,
  samePlanSteps,
  type PlanCheckScope,
  type PlanCheckRefusal,
} from '../../lib/neo/todo-follow-up.ts';
import { parseAddress } from '../../lib/mailbox/address.ts';
import {
  neoRemainingKey,
  type NeoRemaining,
  type NeoRemainingReport,
} from '../../lib/neo/todo-remaining.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { NeoAskTodoRepository } from './neo-ask-todo-repository.ts';
import { readTodoRoles } from './work-started-sessions-worker.ts';
import { WorkDeliveryInputRepository } from './work-delivery-input-repository.ts';

class NeoPlanCheckWorker {
  constructor(private readonly db: Database) {}

  checkScope(ref: WorkRef, sessionId: string, attempt?: string, model?: string): PlanCheckScope {
    const store = new NeoAskTodoRepository(this.db);
    if (attempt) {
      const row = this.db
        .prepare(`SELECT t.id FROM neo_todos t JOIN neo_matters m ON m.id = t.matter_id
        WHERE m.session_id = ? AND json_extract(t.plan_check_json, '$.attempt.id') = ?`)
        .get(sessionId, attempt) as { id: string } | null;
      const todo = row && store.getCheckable(row.id);
      const facts = todo && store.planFacts(todo);
      const open = facts && currentPlanAttempt(facts);
      if (!todo || todo.blockedBy === 'failure' || !facts || open?.outcome !== null)
        return { delivery: null, todo: null, doer: null };
      return {
        delivery: {
          todoId: todo.id,
          model: model ?? null,
          stepIds: facts.steps.map(({ id }) => id),
        },
        todo: { projectId: store.getMatter(todo.askId)?.projectId ?? null },
        doer: this.doer(todo.id),
      };
    }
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

  settingsApplied(askId: string, todoId: string, attempt: string): boolean {
    return !!this.db
      .prepare(`SELECT 1 FROM neo_questions q
        JOIN neo_pack_preference_proposals p ON p.question_id = q.id
        WHERE q.matter_id = ? AND q.state = 'answered' AND q.todo_id = ?
          AND json_extract(q.subject_json, '$.attempt') = ? AND p.applied_at IS NOT NULL
        LIMIT 1`)
      .get(askId, todoId, attempt);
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
      .prepare(`SELECT t.remaining_json AS json, i.outcome FROM neo_todos t
        LEFT JOIN work_delivery_inputs i ON i.id = json_extract(t.remaining_json, '$.asked.input')
        WHERE t.id = ?`)
      .get(todoId) as {
      json: string | null;
      outcome: string | null;
    } | null;
    if (!row) return null;
    const outcome = row.outcome ? (JSON.parse(row.outcome) as { failure?: string }) : null;
    return {
      remaining: row.json ? (JSON.parse(row.json) as NeoRemaining) : null,
      doer: this.doer(todoId)?.ref ?? null,
      input: outcome && { failure: outcome.failure ?? null },
    };
  }

  recordAsked(todoId: string, asked: Extract<NeoRemaining, { asked?: unknown }>['asked']): void {
    this.db
      .prepare(`UPDATE neo_todos SET remaining_json = CASE
          WHEN ?1 IS NULL THEN json_remove(remaining_json, '$.asked')
          WHEN json_extract(remaining_json, '$.asked.id') = json_extract(?1, '$.id')
            THEN json_set(remaining_json, '$.asked', json(?1))
          ELSE json_set(json_remove(COALESCE(remaining_json, '{}'), '$.bare', '$.report.items'),
            '$.asked', json(?1)) END
        WHERE id = ?2 AND json_extract(COALESCE(remaining_json, '{}'), '$.legacy') IS NULL`)
      .run(asked ? JSON.stringify(asked) : null, todoId);
  }

  keepRemainingAnswer(before: NeoTodo, doneWhen: string): void {
    this.db
      .prepare(`UPDATE neo_todos SET remaining_json = json_set(remaining_json, '$.asked.key', ?1)
        WHERE id = ?2 AND json_extract(remaining_json, '$.asked.key') = ?3`)
      .run(
        neoRemainingKey({ instruction: before.instruction, doneWhen }),
        before.id,
        neoRemainingKey(before)
      );
  }

  recordRemaining(
    to: { todoId: string; question?: string } | { doer: string },
    reply:
      | { report: NeoRemainingReport }
      | { bare: number }
      | { asked: { input: string | null; pending: null } }
  ): boolean {
    return (
      this.db
        .prepare(`UPDATE neo_todos
          SET remaining_json = json_patch(COALESCE(remaining_json, '{}'), ?1)
          WHERE json_extract(COALESCE(remaining_json, '{}'), '$.legacy') IS NULL
            AND (id = ?2 OR (json_extract(remaining_json, '$.asked.doer') = ?3
              AND state IN ('doing', 'blocked')))
            AND (?4 IS NULL OR json_extract(remaining_json, '$.asked.id') = ?4)`)
        .run(
          JSON.stringify(reply),
          'todoId' in to ? to.todoId : null,
          'doer' in to ? to.doer : null,
          'question' in to ? (to.question ?? null) : null
        ).changes > 0
    );
  }

  updateAttempt(todoId: string, previous: NeoPlanCheck | undefined, attempt: NeoPlanAttempt) {
    return this.db.transaction(() => {
      const store = new NeoAskTodoRepository(this.db);
      const todo = store.getCheckable(todoId);
      if (!todo || todo.blockedBy === 'failure') return false;
      const facts = store.planFacts(todo);
      if (
        !facts.steps.length ||
        !matchesPlanSubject(attempt.key, facts.subject) ||
        JSON.stringify(todo.planCheck) !== JSON.stringify(previous)
      )
        return false;
      return this.save(todo.id, { attempt });
    })();
  }

  private save(todoId: string, check: NeoPlanCheck, openAttempt: string | null = null) {
    return (
      this.db
        .prepare(`UPDATE neo_todos SET plan_check_json = ?1 WHERE id = ?2
      AND (?3 IS NULL OR (json_extract(plan_check_json, '$.attempt.id') = ?3
        AND json_extract(plan_check_json, '$.attempt.outcome') IS NULL))`)
        .run(JSON.stringify(check), todoId, openAttempt).changes === 1
    );
  }

  record(
    todoId: string,
    check: RecordedPlanCheck,
    report?: { attempt: string; notes: string | null; at: number }
  ): PlanCheckRefusal['reason'] | null {
    return this.db.transaction(() => {
      const store = new NeoAskTodoRepository(this.db);
      const todo = store.getCheckable(todoId);
      const refusal = report ? 'plan_check_attempt_closed' : 'steps_changed';
      if (!todo || !check.stepIds.length || (report && todo.blockedBy === 'failure'))
        return refusal;
      if (!report && recordedPlanAttempt(todo)) return 'plan_check_attempt_closed';
      const facts = store.planFacts(todo);
      const { steps, subject } = facts;
      if (
        !samePlanSteps(check.stepIds, steps) ||
        (check.subject && !matchesPlanSubject(check.subject, subject))
      )
        return refusal;
      if (report) {
        const attempt = currentPlanAttempt(facts);
        if (attempt?.id !== report.attempt || attempt.outcome !== null || !check.verdict)
          return refusal;
        const verdict = { ...attempt, outcome: check.verdict, notes: report.notes, at: report.at };
        return this.save(todoId, { attempt: verdict }, attempt.id) ? null : refusal;
      }
      return this.save(todoId, check) ? null : refusal;
    })();
  }
}

export const neoPlanCheckReads = defineRepositoryOp(
  'neo.planCheckReads',
  'read',
  NeoPlanCheckWorker,
  ['checkScope', 'doer', 'remaining', 'settingsApplied']
);
export const neoPlanCheckWrites = defineRepositoryOp(
  'neo.planCheckWrites',
  'write',
  NeoPlanCheckWorker,
  ['record', 'updateAttempt', 'recordRemaining', 'recordAsked']
);
