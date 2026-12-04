import type { NeoAskLifecycleFacts } from '../../lib/neo/ask-lifecycle.ts';
import type { Database } from '../sqlite-compat.ts';

export const NEO_ADVISORY_QUESTION = (question: string) =>
  `EXISTS (SELECT 1 FROM neo_pack_preference_proposals p WHERE p.question_id = ${question}.id
    AND json_extract(p.values_json, '$.hold') = 0)`;

type Row = Omit<NeoAskLifecycleFacts, 'todoStates' | 'openQuestionAdvisory'> & {
  id: string;
  sessionId: string;
  title: string;
  todos: string;
  openQuestionAdvisory: string;
};

export function readOpenAskLifecycleFacts(db: Database) {
  const rows = db
    .prepare(`SELECT a.id, a.session_id AS sessionId, a.title, a.updated_at AS updatedAt,
    (SELECT json_object('since', MAX(t.updated_at), 'states', json_group_array(DISTINCT t.state))
      FROM neo_todos t WHERE t.ask_id = a.id) AS todos,
    (SELECT json_group_array(DISTINCT ${NEO_ADVISORY_QUESTION('q')}) FROM neo_questions q
      WHERE q.ask_id = a.id AND q.state = 'open') AS openQuestionAdvisory,
    a.id IN (SELECT parent_id FROM neo_asks WHERE status = 'open' AND parent_id IS NOT NULL) AS hasOpenChild,
    (SELECT s.status FROM sessions s WHERE s.id = a.session_id) AS sessionStatus,
    (SELECT g.status FROM neo_goals g WHERE g.id = a.goal_id) AS goalStatus
    FROM neo_asks a WHERE a.status = 'open'`)
    .all() as Row[];
  return rows.map(({ todos, openQuestionAdvisory, ...row }) => {
    const { since, states } = JSON.parse(todos) as { since: number | null; states: string[] };
    return {
      ...row,
      since: since ?? row.updatedAt,
      todoStates: states,
      openQuestionAdvisory: JSON.parse(openQuestionAdvisory) as number[],
    };
  });
}
