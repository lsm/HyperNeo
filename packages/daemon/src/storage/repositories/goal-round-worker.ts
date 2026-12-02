import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import {
  GOAL_NEEDS_HUMAN,
  GOAL_PLACE,
  GOAL_ROUND_START,
  GOAL_STEP_SUBMIT,
  admitRoundAction,
  placeOf,
  roundPromptUuid,
  roundEndQuestion,
  type GoalPlace,
  type GoalPlaceFacts,
  type GoalRoundAction,
  type GoalRoundActFacts,
} from '../../lib/goals/goal-round-admit.ts';
import type { Database } from '../sqlite-compat.ts';
import { GoalStepRows } from './goal-step-worker.ts';
import { JobQueueRepository } from './job-queue-repository.ts';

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
  queueGoalPlace(db, event.goalId);
}

function queueGoalPlace(db: Database, goalId: string): void {
  new JobQueueRepository(db).enqueueUniquePending({
    queue: GOAL_PLACE,
    payload: { goalId },
    matchPayload: { goalId },
    activeStatuses: ['pending'],
    maxRetries: 5,
  });
}

export function openGoalRoundSession(db: Database, sessionId: string): boolean {
  return !!db
    .prepare('SELECT 1 FROM goal_rounds WHERE session_id = ? AND ended_at IS NULL')
    .get(sessionId);
}

export function insertGoalQuestion(
  db: Database,
  question: { id: string; goalId: string; text: string; askedAt: number }
): void {
  db.prepare('INSERT INTO goal_questions (id, goal_id, text, asked_at) VALUES (?, ?, ?, ?)').run(
    question.id,
    question.goalId,
    question.text,
    question.askedAt
  );
  new JobQueueRepository(db).enqueue({
    queue: GOAL_NEEDS_HUMAN,
    payload: { questionId: question.id },
    maxRetries: 5,
  });
}

export interface GoalQuestion {
  id: string;
  goalId: string;
  text: string;
  askedAt: number;
  answeredAt: number | null;
  answer: string | null;
}

export interface GoalCardQuestion extends GoalQuestion {
  cardId: string | null;
}

const QUESTION = `SELECT id, goal_id AS goalId, text, asked_at AS askedAt,
  answered_at AS answeredAt, answer FROM goal_questions`;

export interface GoalRoundStartFacts {
  round: GoalRound;
  planner: { provider: string; model: string; effort: string };
  ownerSessionId: string | null;
  title: string;
}

export interface GoalRoundActWrite {
  roundId: string;
  action: GoalRoundAction;
  revision: number;
  note: string;
  summary: string;
  steps: { id: string; title: string; doneWhen: string; instruction: string; plan: boolean }[];
  question: { id: string; text: string } | null;
  evidence: string | null;
  by: string;
  sessionId: string | null;
  now: number;
}

export class GoalRoundRows {
  constructor(private readonly db: Database) {}

  actFacts(roundId: string): GoalRoundActFacts {
    const round = this.get(roundId);
    const goal = round
      ? (this.db
          .prepare('SELECT id, title, revision, status FROM neo_goals WHERE id = ?')
          .get(round.goalId) as GoalRoundActFacts['goal'])
      : null;
    const open = this.db
      .prepare("SELECT COUNT(*) AS open FROM goal_steps WHERE goal_id = ? AND status = 'open'")
      .get(round?.goalId ?? '') as { open: number };
    return { round, goal, openSteps: open.open };
  }

  act(write: GoalRoundActWrite): string | null {
    const facts = this.actFacts(write.roundId);
    const refusal = admitRoundAction(facts, { ...write, steps: write.steps.length });
    if (refusal) return refusal;
    const goalId = facts.goal!.id;
    const complete = write.action === 'complete' ? 1 : 0;
    this.db
      .prepare('UPDATE goal_rounds SET outcome = ?, note = ?, observed_revision = ? WHERE id = ?')
      .run(write.action, write.note, write.revision, write.roundId);
    this.db
      .prepare(
        `UPDATE neo_goals SET summary = ?1, revision = revision + 1, updated_at = ?2,
           status = CASE WHEN ?3 THEN 'completed' ELSE status END,
           completed_at = CASE WHEN ?3 THEN ?2 ELSE completed_at END WHERE id = ?4`
      )
      .run(write.summary, write.now, complete, goalId);
    const steps = new GoalStepRows(this.db);
    const jobs = new JobQueueRepository(this.db);
    for (const step of write.steps) {
      steps.create({ ...step, goalId, roundId: write.roundId, createdAt: write.now });
      jobs.enqueue({
        queue: GOAL_STEP_SUBMIT,
        payload: { stepId: step.id, goalId },
        maxRetries: 5,
      });
    }
    if (write.question)
      insertGoalQuestion(this.db, { ...write.question, goalId, askedAt: write.now });
    if (write.evidence !== null)
      appendGoalEvent(this.db, {
        goalId,
        at: write.now,
        kind: 'complete',
        by: write.by,
        detail: { evidence: write.evidence },
      });
    return null;
  }

  placeFacts(
    goalId: string
  ): { revision: number; last: GoalRound | null; facts: GoalPlaceFacts } | null {
    const goal = this.db
      .prepare('SELECT status, revision, planner FROM neo_goals WHERE id = ?')
      .get(goalId) as { status: string; revision: number; planner: string | null } | null;
    if (!goal?.planner) return null;
    const last = this.db
      .prepare(`${ROUND} WHERE goal_id = ? ORDER BY number DESC LIMIT 1`)
      .get(goalId) as GoalRound | null;
    const count = (sql: string) => (this.db.prepare(sql).get(goalId) as { n: number }).n;
    const facts = {
      status: goal.status,
      unansweredQuestions: count(
        'SELECT COUNT(*) AS n FROM goal_questions WHERE goal_id = ? AND answered_at IS NULL'
      ),
      running: !!last && last.endedAt === null,
      lastCursor: last?.eventCursor ?? null,
      lastSeq: count('SELECT COALESCE(MAX(seq), 0) AS n FROM goal_events WHERE goal_id = ?'),
      openSteps: count(
        "SELECT COUNT(*) AS n FROM goal_steps WHERE goal_id = ? AND status = 'open'"
      ),
    };
    return { revision: goal.revision, last, facts };
  }

  place(
    goalId: string,
    roundId: string,
    now: number
  ): { place: GoalPlace | null; roundId?: string } {
    const read = this.placeFacts(goalId);
    if (!read) return { place: null };
    const { revision, last, facts } = read;
    const place = placeOf(facts);
    if (place !== 'think') return { place };
    this.db
      .prepare(
        `INSERT INTO goal_rounds (id, goal_id, number, started_at, observed_revision, event_cursor)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(roundId, goalId, (last?.number ?? 0) + 1, now, revision, facts.lastSeq);
    new JobQueueRepository(this.db).enqueue({
      queue: GOAL_ROUND_START,
      payload: { roundId },
      maxRetries: 5,
    });
    return { place, roundId };
  }

  startFacts(roundId: string): GoalRoundStartFacts | null {
    const round = this.get(roundId);
    const goal = round
      ? (this.db
          .prepare(
            'SELECT planner, owner_session_id AS ownerSessionId, title FROM neo_goals WHERE id = ?'
          )
          .get(round.goalId) as {
          planner: string | null;
          ownerSessionId: string | null;
          title: string;
        } | null)
      : null;
    if (!round || round.endedAt !== null || !goal?.planner) return null;
    return {
      round,
      planner: JSON.parse(goal.planner),
      ownerSessionId: goal.ownerSessionId,
      title: goal.title,
    };
  }

  link(roundId: string, sessionId: string): void {
    this.db
      .prepare('UPDATE goal_rounds SET session_id = ? WHERE id = ? AND ended_at IS NULL')
      .run(sessionId, roundId);
  }

  openLinked(): { id: string; sessionId: string }[] {
    return this.db
      .prepare(
        'SELECT id, session_id AS sessionId FROM goal_rounds WHERE ended_at IS NULL AND session_id IS NOT NULL'
      )
      .all() as { id: string; sessionId: string }[];
  }

  deliveryPending(sessionId: string): boolean {
    return !!this.db
      .prepare(
        `SELECT 1 FROM job_queue WHERE status IN ('pending', 'processing')
           AND ((queue = 'message_delivery' AND json_extract(payload, '$.sessionId') = ?1)
             OR (queue = 'mailbox' AND json_extract(payload, '$.to.sessionId') = ?1))
         LIMIT 1`
      )
      .get(sessionId);
  }

  promptFailed(sessionId: string, roundId: string): boolean {
    return !!this.db
      .prepare(
        `SELECT 1 FROM sdk_messages WHERE session_id = ? AND sdk_uuid = ?
           AND message_type = 'user' AND send_status = 'failed' LIMIT 1`
      )
      .get(sessionId, roundPromptUuid(roundId));
  }

  openBySession(sessionId: string): string | null {
    const row = this.db
      .prepare('SELECT id FROM goal_rounds WHERE session_id = ? AND ended_at IS NULL')
      .get(sessionId) as { id: string } | null;
    return row?.id ?? null;
  }

  end(roundId: string, questionId: string, failure: string | null, now: number): boolean {
    const round = this.get(roundId);
    if (!round || round.endedAt !== null) return false;
    this.db
      .prepare(
        "UPDATE goal_rounds SET ended_at = ?, outcome = COALESCE(outcome, 'none') WHERE id = ?"
      )
      .run(now, roundId);
    const text = roundEndQuestion(round.number, round.outcome, failure);
    if (text)
      insertGoalQuestion(this.db, { id: questionId, goalId: round.goalId, text, askedAt: now });
    queueGoalPlace(this.db, round.goalId);
    return true;
  }

  question(id: string): GoalQuestion | null {
    return (this.db.prepare(`${QUESTION} WHERE id = ?`).get(id) as GoalQuestion | null) ?? null;
  }

  cardQuestion(cardId: string): GoalQuestion | null {
    return (
      (this.db
        .prepare(
          `WITH RECURSIVE chain(id) AS (
             SELECT ?1 UNION SELECT q.id FROM neo_questions q JOIN chain ON q.replaced_by = chain.id
           ) ${QUESTION} WHERE id IN (SELECT id FROM chain) AND answered_at IS NULL LIMIT 1`
        )
        .get(cardId) as GoalQuestion | null) ?? null
    );
  }

  questionsSince(goalId: string, since: number): GoalCardQuestion[] {
    return this.db
      .prepare(
        `WITH RECURSIVE listed AS (
           SELECT id FROM goal_questions
           WHERE goal_id = ?1 AND (answered_at IS NULL OR asked_at >= ?2)
         ), chain(root, id) AS (
           SELECT id, id FROM listed
           UNION SELECT chain.root, q.replaced_by FROM neo_questions q
             JOIN chain ON q.id = chain.id WHERE q.replaced_by IS NOT NULL
         )
         SELECT g.id, g.goal_id AS goalId, g.text, g.asked_at AS askedAt,
           g.answered_at AS answeredAt, g.answer,
           (SELECT c.id FROM chain c JOIN neo_questions n ON n.id = c.id
             WHERE c.root = g.id AND n.replaced_by IS NULL LIMIT 1) AS cardId
         FROM goal_questions g WHERE g.id IN (SELECT id FROM listed)
         ORDER BY g.asked_at, g.id`
      )
      .all(goalId, since) as GoalCardQuestion[];
  }

  answer(question: GoalQuestion, answer: string, by: string, now: number): boolean {
    const stamped = this.db
      .prepare(
        'UPDATE goal_questions SET answered_at = ?, answer = ? WHERE id = ? AND answered_at IS NULL'
      )
      .run(now, answer, question.id);
    if (stamped.changes === 0) return false;
    appendGoalEvent(this.db, {
      goalId: question.goalId,
      at: now,
      kind: 'answer',
      by,
      detail: { questionId: question.id, question: question.text, answer },
    });
    return true;
  }

  sink(goalId: string): { id: string; settings: unknown } | null {
    const row = this.db.prepare('SELECT sink FROM neo_goals WHERE id = ?').get(goalId) as {
      sink: string | null;
    } | null;
    return row?.sink ? JSON.parse(row.sink) : null;
  }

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
  'actFacts',
  'sink',
  'startFacts',
  'openBySession',
  'openLinked',
  'deliveryPending',
  'promptFailed',
  'placeFacts',
  'question',
  'questionsSince',
]);
export const goalRoundWrites = defineRepositoryOp('goal_rounds.write', 'write', GoalRoundRows, [
  'act',
  'place',
  'link',
  'end',
  'answer',
]);
