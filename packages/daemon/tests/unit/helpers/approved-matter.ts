import type { NeoAsk } from '@hyperneo/shared/types/neo-ask';
import type { NeoAskTodoRepository } from '../../../src/storage/repositories/neo-ask-todo-repository.ts';

export function approveMatter(store: NeoAskTodoRepository, ask: NeoAsk): NeoAsk {
  const questionId = `${ask.id}-approval`;
  const card = store.askQuestion(
    questionId,
    { sessionId: ask.sessionId },
    {
      text: ask.title,
      kind: 'yesno',
      options: null,
      multiple: false,
      noLabel: null,
      yesLabel: null,
    },
    1
  );
  store.answerQuestion(card, 'yes', 'button', 1);
  store.matterProposals.writeMatterProposal({
    questionId,
    draft: {
      projectId: null,
      goalId: null,
      title: ask.title,
      topic: null,
      request: ask.request,
      sourcePlan: null,
    },
  });
  store.matterProposals.writeMatterProposal({ questionId, matterId: ask.id });
  return ask;
}
