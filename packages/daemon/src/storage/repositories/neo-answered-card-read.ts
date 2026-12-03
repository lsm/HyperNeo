import { NEO_ANSWERED_CARDS_LIMIT } from '../../lib/neo/answered-cards.ts';

export const ASK_FAMILY_IN_CONVERSATION = `FROM neo_asks a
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
