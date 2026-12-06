import type { NeoAnsweredCard } from '@hyperneo/shared/types/neo-answered-card';
import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import type { Database } from '../sqlite-compat.ts';
import { NEO_ANSWERED_CARDS_LIMIT } from '../../lib/neo/answered-cards.ts';

const ASK_FAMILY_IN_CONVERSATION = `FROM neo_asks a
  LEFT JOIN neo_asks parent ON parent.id = a.parent_id
  WHERE (COALESCE(parent.session_id, a.session_id) = ?1
    OR substr(COALESCE(parent.session_id, a.session_id), 1, 4) <> 'neo:')`;

export const NEO_RECENT_ANSWERS = `SELECT q.id, q.ask_id AS askId, q.kind, q.text, q.options, q.todos,
    q.cause, q.yes_label AS yesLabel, q.no_label AS noLabel, q.answer,
    q.answered_at AS answeredAt, q.answered_by AS answeredBy
  FROM neo_questions q
  WHERE q.answered_by IS NOT NULL AND q.answered_at IS NOT NULL
    AND EXISTS (SELECT 1 ${ASK_FAMILY_IN_CONVERSATION} AND a.id = q.ask_id)
  ORDER BY q.answered_at DESC, q.id DESC LIMIT ${NEO_ANSWERED_CARDS_LIMIT}`;

type RecentAnswerRow = Pick<
  Extract<NeoQuestion, { askId: string }>,
  'id' | 'askId' | 'cause' | 'text' | 'yesLabel' | 'noLabel'
> &
  Pick<NeoAnsweredCard, 'kind' | 'answeredAt' | 'answeredBy'> & {
    options: string | null;
    todos: string;
    answer: string | null;
  };

export function readNeoConversationAskIds(
  db: Database,
  root: string | null,
  ids: readonly string[]
) {
  const rows = db
    .prepare(`SELECT a.id ${ASK_FAMILY_IN_CONVERSATION}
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
      `SELECT q.ask_id AS askId, q.state, q.held_at AS heldAt, EXISTS (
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
    readNeoConversationAskIds(db, root, [question.askId]).has(question.askId)
    ? { ...question, askId: question.askId }
    : null;
}
