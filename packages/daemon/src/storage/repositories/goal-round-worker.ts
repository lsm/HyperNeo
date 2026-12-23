import { goalMandateProblem } from '../../lib/neo/goal-ask-link.ts';
import { NeoMatterRepository } from './neo-matter-repository.ts';
import { SessionGoalRepository } from './session-goal-repository.ts';
import type { GoalReadingSource } from '@hyperneo/shared';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import {
  GOAL_NEEDS_HUMAN,
  GOAL_PLACE,
  GOAL_ROUND_START,
  GOAL_STEP_SUBMIT,
  GOAL_WAKE,
  MAX_UNCHANGED_TIMED_WAITS,
  admitRoundAction,
  placeOf,
  roundPromptUuid,
  roundEndQuestion,
  type GoalMeasure,
  type GoalPlace,
  type GoalPlaceFacts,
  type GoalRoundAction,
  type GoalRoundActFacts,
} from '../../lib/goals/goal-round-admit.ts';
import type { ReactiveDatabase } from '../reactive-database.ts';
import type { Database } from '../sqlite-compat.ts';
import { markGoalActivity } from './activity-marks-worker.ts';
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
  measure: GoalMeasure | null;
  waitUntil: number | null;
}

export interface GoalEvent {
  goalId: string;
  seq: number;
  at: number;
  kind: string;
  by: string;
  detail: Record<string, unknown>;
}

const WITHDRAWN = `EXISTS (
  SELECT 1 FROM goal_events e
  WHERE e.goal_id = goal_rounds.goal_id AND e.seq > goal_rounds.event_cursor
    AND e.kind = 'edit' AND json_extract(e.detail, '$.status') IN ('paused', 'completed', 'archived')
)`;

const ROUND = `SELECT id, goal_id AS goalId, number, session_id AS sessionId, started_at AS startedAt,
  ended_at AS endedAt, observed_revision AS observedRevision, event_cursor AS eventCursor, outcome,
  note, measure, wait_until AS waitUntil FROM goal_rounds`;

type RoundRow = Omit<GoalRound, 'measure'> & { measure: string | null };

function readRound(row: RoundRow): GoalRound {
  return { ...row, measure: row.measure === null ? null : JSON.parse(row.measure) };
}

export function insertGoalEvent(db: Database, event: Omit<GoalEvent, 'seq'>): void {
  db.prepare(
    `INSERT INTO goal_events (goal_id, seq, at, kind, by, detail)
     SELECT ?1, COALESCE(MAX(seq), 0) + 1, ?2, ?3, ?4, ?5 FROM goal_events WHERE goal_id = ?1`
  ).run(event.goalId, event.at, event.kind, event.by, JSON.stringify(event.detail));
}

export function appendGoalEvent(db: Database, event: Omit<GoalEvent, 'seq'>): void {
  if (
    event.kind === 'edit' &&
    ['mandateRef', 'mandateRev', 'doneTest'].some((key) => key in event.detail)
  ) {
    const row = db.prepare('SELECT revision FROM neo_goals WHERE id = ?').get(event.goalId) as {
      revision: number;
    };
    event = { ...event, detail: { ...event.detail, revision: row.revision } };
  }
  insertGoalEvent(db, event);
  queueGoalPlace(db, event.goalId, event.at);
}

export function queueGoalPlace(db: Database, goalId: string, at: number): void {
  enqueueGoalPlace(db, goalId);
  markGoalActivity(db, goalId, at);
}

export function enqueueGoalPlace(db: Database, goalId: string): void {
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
  question: {
    id: string;
    goalId: string;
    text: string;
    askedAt: number;
    purpose?: GoalQuestion['purpose'];
    roundId?: string;
  }
): void {
  db.prepare(
    'INSERT INTO goal_questions (id, goal_id, text, asked_at, purpose, round_id) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(
    question.id,
    question.goalId,
    question.text,
    question.askedAt,
    question.purpose ?? null,
    question.roundId ?? null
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
  purpose: 'standard' | 'confirm' | null;
  roundId: string | null;
}

export interface GoalCardQuestion extends GoalQuestion {
  cardId: string | null;
  actionable: number;
}

const CURRENT_STANDARD = `NOT EXISTS (
  SELECT 1 FROM goal_rounds r JOIN goal_events e ON e.goal_id = r.goal_id
  WHERE r.id = goal_questions.round_id AND r.goal_id = goal_questions.goal_id
    AND e.seq > r.event_cursor AND e.kind = 'edit' AND json_type(e.detail, '$.doneTest') IS NOT NULL
    AND COALESCE(json_extract(e.detail, '$.revision') > r.observed_revision, e.at >= goal_questions.asked_at)
)`;
const CURRENT_QUESTION = `(answered_at IS NOT NULL OR purpose IS NOT 'confirm' OR ${CURRENT_STANDARD})`;

const QUESTION = `SELECT id, goal_id AS goalId, text, asked_at AS askedAt,
  answered_at AS answeredAt, answer, purpose, round_id AS roundId FROM goal_questions`;

export interface GoalRoundStartFacts {
  round: GoalRound;
  planner: { provider: string; model: string; effort: string };
  ownerSessionId: string | null;
  title: string;
}

export interface GoalRoundActWrite {
  saved?: string | null;
  roundId: string;
  action: GoalRoundAction;
  revision: number;
  note: string;
  summary: string;
  steps: { id: string; title: string; doneWhen: string; instruction: string; plan: boolean }[];
  question: { id: string; text: string } | null;
  measure: GoalMeasure;
  until?: number;
  by: string;
  sessionId: string | null;
  now: number;
}

export class GoalRoundRows {
  constructor(
    private readonly db: Database,
    private readonly changes?: Pick<ReactiveDatabase, 'notifyChange'>
  ) {}

  actFacts(roundId: string, action: GoalRoundAction, until?: number): GoalRoundActFacts {
    const round = this.get(roundId);
    const goal = round
      ? (this.db
          .prepare(
            'SELECT id, title, revision, status, done_test AS doneTest FROM neo_goals WHERE id = ?'
          )
          .get(round.goalId) as GoalRoundActFacts['goal'])
      : null;
    const counts = this.db
      .prepare(
        "SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE status = 'open') AS open FROM goal_steps WHERE goal_id = ?"
      )
      .get(round?.goalId ?? '') as { open: number; total: number };
    const events = round ? this.eventsAfter(round.goalId, 0, -1) : [];
    const confirm =
      round && action === 'complete'
        ? (this.db
            .prepare(
              `SELECT goal_questions.id, CASE WHEN ${CURRENT_STANDARD} THEN answer END AS answer,
                 r.event_cursor AS eventCursor, r.measure
               FROM goal_questions JOIN goal_rounds r
                 ON r.id = goal_questions.round_id AND r.goal_id = goal_questions.goal_id
               WHERE goal_questions.goal_id = ? AND purpose = 'confirm' ORDER BY r.number DESC LIMIT 1`
            )
            .get(round.goalId) as {
            id: string;
            answer: string | null;
            eventCursor: number;
            measure: string | null;
          } | null)
        : null;
    const latestConfirm = confirm && {
      ...confirm,
      measure: confirm.measure === null ? null : JSON.parse(confirm.measure),
    };
    const recentRounds =
      round && action === 'wait' && until !== undefined
        ? this.before(round.goalId, round.number, MAX_UNCHANGED_TIMED_WAITS)
        : [];
    return {
      round,
      goal,
      openSteps: counts.open,
      totalSteps: counts.total,
      events,
      latestConfirm,
      recentRounds,
    };
  }

  act(write: GoalRoundActWrite): string | null {
    const facts = this.actFacts(write.roundId, write.action, write.until);
    const refusal = admitRoundAction(facts, {
      ...write,
      steps: write.steps.length,
      now: Date.now(),
    });
    if (refusal) return refusal;
    const goalId = facts.goal!.id;
    if (write.action === 'step') {
      const goal = new SessionGoalRepository(this.db).get(goalId);
      if (!goal) return 'goal_inactive';
      const problem = goalMandateProblem(
        new NeoMatterRepository(this.db),
        goal,
        write.saved ?? null
      );
      if (problem) return problem;
    }
    const complete = write.action === 'complete' ? 1 : 0;
    this.db
      .prepare(
        'UPDATE goal_rounds SET outcome = ?, note = ?, observed_revision = ?, measure = ?, wait_until = ? WHERE id = ?'
      )
      .run(
        write.action,
        write.note,
        write.revision,
        JSON.stringify(write.measure),
        write.until ?? null,
        write.roundId
      );
    this.db
      .prepare(
        `UPDATE neo_goals SET summary = ?1, revision = revision + 1, updated_at = ?2,
           status = CASE WHEN ?3 THEN 'completed' ELSE status END,
           completed_at = CASE WHEN ?3 THEN ?2 ELSE completed_at END WHERE id = ?4`
      )
      .run(write.summary, write.now, complete, goalId);
    const steps = new GoalStepRows(this.db);
    const jobs = new JobQueueRepository(this.db);
    if (write.until !== undefined)
      jobs.enqueue({ queue: GOAL_WAKE, payload: { goalId }, runAt: write.until });
    for (const step of write.steps) {
      steps.create({ ...step, goalId, roundId: write.roundId, createdAt: write.now });
      jobs.enqueue({
        queue: GOAL_STEP_SUBMIT,
        payload: { stepId: step.id, goalId },
        maxRetries: 5,
      });
    }
    if (write.question) {
      const purpose = !facts.goal!.doneTest?.trim()
        ? 'standard'
        : write.measure.verdict === 'met'
          ? 'confirm'
          : null;
      insertGoalQuestion(this.db, {
        ...write.question,
        goalId,
        askedAt: write.now,
        purpose,
        roundId: purpose === 'confirm' ? write.roundId : undefined,
      });
    }
    if (complete)
      appendGoalEvent(this.db, {
        goalId,
        at: write.now,
        kind: 'complete',
        by: write.by,
        detail: { roundId: write.roundId },
      });
    else markGoalActivity(this.db, goalId, write.now);
    this.changes?.notifyChange('activity_marks');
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
      .get(goalId) as RoundRow | null;
    const count = (sql: string) => (this.db.prepare(sql).get(goalId) as { n: number }).n;
    const facts = {
      status: goal.status,
      unansweredQuestions: count(
        `SELECT COUNT(*) AS n FROM goal_questions WHERE goal_id = ? AND answered_at IS NULL AND ${CURRENT_QUESTION}`
      ),
      running: !!last && last.endedAt === null,
      lastCursor: last?.eventCursor ?? null,
      waitUntil: last?.waitUntil ?? null,
      lastSeq: count('SELECT COALESCE(MAX(seq), 0) AS n FROM goal_events WHERE goal_id = ?'),
      openSteps: count(
        "SELECT COUNT(*) AS n FROM goal_steps WHERE goal_id = ? AND status = 'open'"
      ),
    };
    return { revision: goal.revision, last: last ? readRound(last) : null, facts };
  }

  place(
    goalId: string,
    roundId: string,
    now: number
  ): { place: GoalPlace | null; roundId?: string } {
    this.db
      .prepare(
        `UPDATE goal_rounds SET ended_at = ?, outcome = 'none', note = 'Stopped before dispatch.'
       WHERE goal_id = ? AND ended_at IS NULL AND session_id IS NULL AND ${WITHDRAWN}`
      )
      .run(now, goalId);
    const read = this.placeFacts(goalId);
    if (!read) return { place: null };
    const { revision, last, facts } = read;
    const place = placeOf(facts, now);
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
    markGoalActivity(this.db, goalId, now);
    this.changes?.notifyChange('activity_marks');
    return { place, roundId };
  }

  startFacts(roundId: string): GoalRoundStartFacts | null {
    const round = this.get(roundId);
    const goal = round
      ? (this.db
          .prepare(
            `SELECT planner, owner_session_id AS ownerSessionId, title FROM neo_goals
             WHERE id = ? AND status = 'active' AND EXISTS (
               SELECT 1 FROM goal_rounds WHERE id = ? AND NOT ${WITHDRAWN})`
          )
          .get(round.goalId, roundId) as {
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

  link(roundId: string, sessionId: string): boolean {
    const row = this.db
      .prepare(
        `UPDATE goal_rounds SET session_id = ? WHERE id = ? AND ended_at IS NULL
         AND NOT ${WITHDRAWN} RETURNING goal_id AS goalId`
      )
      .get(sessionId, roundId) as { goalId: string } | null;
    if (!row) return false;
    markGoalActivity(this.db, row.goalId);
    this.changes?.notifyChange('activity_marks');
    return true;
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
      insertGoalQuestion(this.db, {
        id: questionId,
        goalId: round.goalId,
        text,
        askedAt: now,
        roundId,
      });
    queueGoalPlace(this.db, round.goalId, now);
    this.changes?.notifyChange('activity_marks');
    return true;
  }

  question(id: string, view: 'current' | 'answer' = 'current'): GoalQuestion | null {
    return (
      (this.db
        .prepare(`${QUESTION} WHERE id = ?${view === 'current' ? ` AND ${CURRENT_QUESTION}` : ''}`)
        .get(id) as GoalQuestion | null) ?? null
    );
  }

  cardQuestion(cardId: string): GoalQuestion | null {
    return (
      (this.db
        .prepare(
          `WITH RECURSIVE chain(id) AS (
             SELECT ?1 UNION SELECT q.id FROM neo_questions q JOIN chain ON q.replaced_by = chain.id
           ) ${QUESTION} WHERE id IN (SELECT id FROM chain) AND answered_at IS NULL AND ${CURRENT_QUESTION} LIMIT 1`
        )
        .get(cardId) as GoalQuestion | null) ?? null
    );
  }

  questionsSince(goalId: string, since: number): GoalCardQuestion[] {
    return this.db
      .prepare(
        `WITH RECURSIVE listed AS (
           SELECT id FROM goal_questions
           WHERE goal_id = ?1 AND (answered_at IS NULL OR asked_at >= ?2) AND ${CURRENT_QUESTION}
         ), chain(root, id) AS (
           SELECT id, id FROM listed
           UNION SELECT chain.root, q.replaced_by FROM neo_questions q
             JOIN chain ON q.id = chain.id WHERE q.replaced_by IS NOT NULL
         )
         SELECT g.id, g.goal_id AS goalId, g.text, g.asked_at AS askedAt,
           g.answered_at AS answeredAt, g.answer, g.purpose, g.round_id AS roundId,
           n.id AS cardId, (n.state = 'open' AND n.held_at IS NULL) IS TRUE AS actionable
         FROM listed l JOIN goal_questions g ON g.id = l.id
         LEFT JOIN neo_questions n ON n.id = (
           SELECT c.id FROM chain c JOIN neo_questions q ON q.id = c.id
           WHERE c.root = g.id AND q.replaced_by IS NULL LIMIT 1
         )
         ORDER BY g.asked_at, g.id`
      )
      .all(goalId, since) as GoalCardQuestion[];
  }

  answer(
    question: GoalQuestion,
    answer: string,
    by: string,
    now: number,
    answeredBy?: 'button' | 'chat'
  ): boolean | 'standard_changed' {
    const stamped = this.db
      .prepare(
        `UPDATE goal_questions SET answered_at = ?, answer = ? WHERE id = ? AND answered_at IS NULL AND ${CURRENT_QUESTION}`
      )
      .run(now, answer, question.id);
    if (stamped.changes === 0)
      return question.purpose === 'confirm' && !this.question(question.id)
        ? 'standard_changed'
        : false;
    appendGoalEvent(this.db, {
      goalId: question.goalId,
      at: now,
      kind: 'answer',
      by,
      detail: { questionId: question.id, question: question.text, answer, answeredBy },
    });
    if (
      question.purpose === 'standard' &&
      this.db
        .prepare(
          `UPDATE neo_goals SET done_test = ?, revision = revision + 1, updated_at = ?
        WHERE id = ? AND (done_test IS NULL OR trim(done_test) = '')`
        )
        .run(answer, now, question.goalId).changes
    )
      appendGoalEvent(this.db, {
        goalId: question.goalId,
        at: now,
        kind: 'edit',
        by,
        detail: { doneTest: answer },
      });
    this.changes?.notifyChange('activity_marks');
    return true;
  }

  sink(goalId: string): { id: string; settings: unknown } | null {
    const row = this.db.prepare('SELECT sink FROM neo_goals WHERE id = ?').get(goalId) as {
      sink: string | null;
    } | null;
    return row?.sink ? JSON.parse(row.sink) : null;
  }

  get(id: string): GoalRound | null {
    const row = this.db.prepare(`${ROUND} WHERE id = ?`).get(id) as RoundRow | null;
    return row ? readRound(row) : null;
  }

  before(goalId: string, number: number, limit: number): GoalRound[] {
    return (
      this.db
        .prepare(`${ROUND} WHERE goal_id = ? AND number < ? ORDER BY number DESC LIMIT ?`)
        .all(goalId, number, limit) as RoundRow[]
    ).map(readRound);
  }

  readingSources(goalId: string, seqs: readonly number[]): GoalReadingSource[] {
    return this.db
      .prepare(
        `SELECT seq, at, json_extract(detail, '$.stepId') AS stepId,
         json_extract(detail, '$.outcome') AS outcome, json_extract(detail, '$.handoff') AS handoff
       FROM goal_events WHERE goal_id = ? AND kind = 'settle'
         AND seq IN (SELECT value FROM json_each(?)) ORDER BY seq`
      )
      .all(goalId, JSON.stringify(seqs)) as GoalReadingSource[];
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
  'readingSources',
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
