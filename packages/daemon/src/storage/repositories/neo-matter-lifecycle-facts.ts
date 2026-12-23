import type { NeoMatterLifecycleFacts } from '../../lib/neo/matter-lifecycle.ts';
import { NEO_ASK_TURN_OVERDUE } from '../../lib/neo/daemon-cards.ts';
import type { Database } from '../sqlite-compat.ts';

export const NEO_ADVISORY_QUESTION = (question: string) =>
  `EXISTS (SELECT 1 FROM neo_pack_preference_proposals p WHERE p.question_id = ${question}.id
    AND json_extract(p.values_json, '$.hold') = 0)`;

type Row = Omit<NeoMatterLifecycleFacts, 'todoStates' | 'openQuestionAdvisory'> & {
  id: string;
  sessionId: string;
  title: string;
  todos: string;
  openQuestionAdvisory: string;
  answeredAt: number | null;
};

export function readOpenMatterLifecycleFacts(db: Database, ignoreTurnCard = false) {
  const rows = db
    .prepare(`SELECT a.id, a.session_id AS sessionId, a.title, a.done_when AS doneWhen, a.updated_at AS updatedAt,
    (SELECT MAX(q.answered_at) FROM neo_questions q
      WHERE a.done_when IS NOT NULL AND q.matter_id = a.id) AS answeredAt,
    (SELECT json_object('since', MAX(CASE
        WHEN t.state = 'removed' THEN t.updated_at
        WHEN t.state = 'done' THEN COALESCE(t.finished_at, t.updated_at)
      END), 'states', json_group_array(DISTINCT t.state))
      FROM neo_todos t WHERE t.matter_id = a.id) AS todos,
    (SELECT json_group_array(DISTINCT ${NEO_ADVISORY_QUESTION('q')}) FROM neo_questions q
      WHERE q.matter_id = a.id AND q.state = 'open'
        AND (NOT ?1 OR (q.cause IS NOT ?2 AND q.cause IS NOT (?2 || ':' || a.id)))) AS openQuestionAdvisory,
    a.id IN (SELECT parent_id FROM neo_matters WHERE status = 'open' AND parent_id IS NOT NULL) AS hasOpenChild,
    (SELECT s.status FROM sessions s WHERE s.id = a.session_id) AS sessionStatus,
    (SELECT g.status FROM neo_goals g WHERE g.id = a.goal_id) AS goalStatus
    FROM neo_matters a WHERE a.status = 'open'`)
    .all(ignoreTurnCard ? 1 : 0, NEO_ASK_TURN_OVERDUE) as Row[];
  return rows.map(({ todos, openQuestionAdvisory, answeredAt, ...row }) => {
    const { since, states } = JSON.parse(todos) as { since: number | null; states: string[] };
    return {
      ...row,
      since: Math.max(since ?? row.updatedAt, answeredAt ?? 0),
      todoStates: states,
      openQuestionAdvisory: JSON.parse(openQuestionAdvisory) as number[],
    };
  });
}
