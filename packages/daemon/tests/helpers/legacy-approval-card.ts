import { cardAskId } from '../../src/lib/neo/card-ask.ts';
import type { NeoAskTodoRepository } from '../../src/storage/repositories/neo-ask-todo-repository.ts';
import type { Database } from '../../src/storage/sqlite-compat.ts';

export function attachLegacyApproval(
  db: Database,
  store: NeoAskTodoRepository,
  questionId: string,
  sessionId: string
) {
  const askId = cardAskId(questionId);
  store.openMatter({
    id: askId,
    sessionId,
    projectId: null,
    originMessageId: null,
    title: 'Legacy approval',
    request: 'Approve a synthetic change.',
    createdAt: 1,
  });
  db.prepare('UPDATE neo_questions SET matter_id = ?, session_id = NULL WHERE id = ?').run(
    askId,
    questionId
  );
  return askId;
}
