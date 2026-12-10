import { approveMatter } from './approved-matter.ts';
import type { NeoAskTodoRepository } from '../../../src/storage/repositories/neo-ask-todo-repository.ts';

export function historicalAsk(store: NeoAskTodoRepository, sessionId: string, title: string) {
  return (
    store.findMatter(sessionId, null, title, null) ??
    approveMatter(
      store,
      store.openMatter({
        id: crypto.randomUUID(),
        sessionId,
        projectId: null,
        originMessageId: null,
        title,
        request: title,
        createdAt: 1,
      })
    )
  );
}
