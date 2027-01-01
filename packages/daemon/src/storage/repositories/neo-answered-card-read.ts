import type { NeoAnsweredCard } from '@hyperneo/shared/types/neo-answered-card';
import type {
  NeoQuestion,
  NeoQuestionAction,
  NeoQuestionAnswer,
} from '@hyperneo/shared/types/neo-ask';
import type { Database } from '../sqlite-compat.ts';
import { NEO_ANSWERED_CARDS_LIMIT } from '../../lib/neo/answered-cards.ts';

const MATTER_FAMILY_IN_CONVERSATION = `FROM neo_matters a
  LEFT JOIN neo_matters parent ON parent.id = a.parent_id
  WHERE (COALESCE(parent.session_id, a.session_id) = ?1
    OR substr(COALESCE(parent.session_id, a.session_id), 1, 4) <> 'neo:')`;

const NEO_RECENT_ANSWERS = `SELECT q.id, q.matter_id AS askId, q.todo_id AS todoId, q.kind, q.text, q.options, q.todos,
    q.cause, q.subject_json AS subject, q.yes_label AS yesLabel, q.no_label AS noLabel, q.answer,
    q.answered_at AS answeredAt, q.answered_by AS answeredBy
  FROM neo_questions q
  WHERE q.answered_by IS NOT NULL AND q.answered_at IS NOT NULL
    AND ((q.matter_id IS NULL AND (q.session_id = ?1 OR substr(q.session_id, 1, 4) <> 'neo:'))
      OR EXISTS (SELECT 1 ${MATTER_FAMILY_IN_CONVERSATION} AND a.id = q.matter_id))
  ORDER BY q.answered_at DESC, q.id DESC LIMIT ${NEO_ANSWERED_CARDS_LIMIT}`;

export type RecentAnswerRow = Pick<
  NeoQuestion,
  'id' | 'todoId' | 'cause' | 'text' | 'yesLabel' | 'noLabel'
> &
  Pick<NeoAnsweredCard, 'kind' | 'answeredAt' | 'answeredBy'> & {
    askId: string | null;
    options: string | null;
    subject: string | null;
    todos: string;
    answer: string | null;
  };

export function decodeRecentAnswerRow({ askId, todoId, subject, ...row }: RecentAnswerRow) {
  return {
    ...row,
    ...(askId === null ? {} : { askId }),
    ...(subject ? { subject: JSON.parse(subject) as NeoQuestion['subject'] } : {}),
    ...(todoId ? { todoId } : {}),
    options: row.options ? (JSON.parse(row.options) as string[]) : null,
    answer: row.answer ? (JSON.parse(row.answer) as NeoQuestionAnswer) : null,
    todos: JSON.parse(row.todos) as string[],
  };
}

export function readNeoConversationMatterIds(
  db: Database,
  root: string | null,
  ids: readonly string[]
) {
  const rows = db
    .prepare(`SELECT a.id ${MATTER_FAMILY_IN_CONVERSATION}
    AND a.id IN (SELECT value FROM json_each(?2))`)
    .all(root, JSON.stringify(ids)) as { id: string }[];
  return new Set(rows.map(({ id }) => id));
}

export function readNeoRecentAnswerRows(db: Database, root: string | null) {
  return db.prepare(NEO_RECENT_ANSWERS).all(root) as RecentAnswerRow[];
}

export function readNeoConversationQuestion(db: Database, root: string, id: string) {
  const question = db
    .prepare(
      `SELECT q.matter_id AS askId, q.state, q.held_at AS heldAt, EXISTS (
        SELECT 1 FROM neo_conversation_asks m WHERE m.conversation_id = substr(?2, 5)
          AND m.created_at > strftime('%Y-%m-%dT%H:%M:%fZ', q.created_at / 1000.0, 'unixepoch')
          AND json_extract(m.payload_json, '$.replyTo.kind') = 'question'
          AND json_extract(m.payload_json, '$.replyTo.id') = q.id) AS replied
      FROM neo_questions q WHERE q.id = ?1`
    )
    .get(id, root) as {
    askId: string | null;
    state: NeoQuestion['state'];
    heldAt: number | null;
    replied: number;
  } | null;
  return question?.askId &&
    readNeoConversationMatterIds(db, root, [question.askId]).has(question.askId)
    ? { ...question, askId: question.askId }
    : null;
}

export function readApprovedTodoAction(db: Database, todoId: string, kind: string) {
  const latest = db
    .prepare(
      `SELECT id, action_json, state = 'answered' AND answered_by = 'button'
          AND json_extract(answer, '$[0]') = json_extract(options, '$[0]') AS approved
        FROM neo_questions
        WHERE matter_id = (SELECT matter_id FROM neo_todos WHERE id = ?1) AND todo_id = ?1
          AND json_extract(action_json, '$.kind') = ?2
        ORDER BY created_at DESC, rowid DESC LIMIT 1`
    )
    .get(todoId, kind) as { id: string; action_json: string; approved: number | null } | undefined;
  return latest?.approved === 1
    ? { id: latest.id, action: JSON.parse(latest.action_json) as NeoQuestionAction }
    : null;
}

export function readNeoReviewActivity(
  db: Database,
  root: string,
  after: number | null,
  through: number
) {
  const since = after ?? -1;
  const todos = db
    .prepare(`SELECT t.title, t.state AS endState, t.finished_at AS finishedAt
    FROM neo_todos t WHERE t.finished_at > ?2 AND t.finished_at <= ?3
      AND t.matter_id IN (SELECT a.id ${MATTER_FAMILY_IN_CONVERSATION})
    ORDER BY t.finished_at, t.id`)
    .all(root, since, through) as { title: string; endState: string; finishedAt: number }[];
  const answers = db
    .prepare(`SELECT q.text AS question, q.answer, q.answered_at AS answeredAt,
      q.kind, q.yes_label AS yesLabel, q.no_label AS noLabel
    FROM neo_questions q
    WHERE q.answered_by IN ('button', 'chat') AND q.answer IS NOT NULL
      AND q.answered_at > ?2 AND q.answered_at <= ?3
      AND (q.session_id = ?1 OR q.matter_id IN (SELECT a.id ${MATTER_FAMILY_IN_CONVERSATION}))
    ORDER BY q.answered_at, q.id`)
    .all(root, since, through) as {
    question: string;
    answer: string;
    answeredAt: number;
    kind: string;
    yesLabel: string | null;
    noLabel: string | null;
  }[];
  const todoTitle = db.prepare('SELECT title FROM neo_todos WHERE id = ?');
  const cards = answers.map(({ question, answer, answeredAt, kind, yesLabel, noLabel }) => ({
    question,
    answeredAt,
    answer: ([JSON.parse(answer)] as (string | string[])[])
      .flat()
      .map((value) => {
        if (kind === 'start')
          return (todoTitle.get(value) as { title: string } | null)?.title ?? value;
        if (kind === 'yesno' && value === 'yes') return yesLabel ?? value;
        if (kind === 'yesno' && value === 'no') return noLabel ?? value;
        return value;
      })
      .join(', '),
  }));
  const attention = db
    .prepare(`SELECT t.title, t.state, a.kind, a.times, a.since
    FROM neo_turn_told a JOIN neo_todos t ON t.id = a.id
    WHERE a.subject_type IN ('todo', 'step') AND a.since <= ?3
      AND (a.told_at > ?2 OR t.state IN ('waiting', 'doing'))
      AND t.matter_id IN (SELECT a.id ${MATTER_FAMILY_IN_CONVERSATION})
    ORDER BY a.told_at DESC, a.kind, a.id LIMIT 100`)
    .all(root, since, through);
  const refusals = db
    .prepare(`SELECT r.operation, r.reason, r.at
    FROM operation_refusals r JOIN sessions s ON s.id = r.session_id
    WHERE (s.id = ?1 OR s.parent_id = ?1) AND r.at > ?2 AND r.at <= ?3 AND r.accepted = 0
    ORDER BY r.at DESC, r.rowid DESC LIMIT 100`)
    .all(root, since, through);
  return { todos, cards, attention, refusals };
}
