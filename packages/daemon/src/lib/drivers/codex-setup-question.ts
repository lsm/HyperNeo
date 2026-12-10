import { openDaemonCard } from '../neo/daemon-card-write.ts';
import { choiceCard } from '../neo/human-card.ts';
import type { NeoAskTodoRepository } from '../../storage/repositories/neo-ask-todo-repository.ts';
import {
  CODEX_SETUP_APPROVE,
  CODEX_SETUP_DECLINE,
  CODEX_SETUP_TEXT,
  NEO_CODEX_SETUP,
} from './codex-setup-text.ts';

export function codexSetupQuestion(store: NeoAskTodoRepository, ensureNeo: () => Promise<string>) {
  const settle = (id: string, approved: boolean) => {
    const question = store.getQuestion(id);
    const ask = question && store.getMatter(question.askId);
    if (ask?.status === 'open')
      store.settleMatter(
        ask,
        approved ? 'done' : 'dropped',
        approved ? 'Codex setup approved.' : 'Codex setup declined.',
        Date.now()
      );
  };
  return {
    async open(id: string) {
      if (store.getQuestion(id)) return;
      const sessionId = await ensureNeo();
      if (store.getQuestion(id)) return;
      openDaemonCard(
        store,
        id,
        { sessionId },
        {
          ...choiceCard(CODEX_SETUP_TEXT, [CODEX_SETUP_APPROVE, CODEX_SETUP_DECLINE]),
          cause: NEO_CODEX_SETUP,
        },
        Date.now()
      );
    },
    answer(id: string) {
      const question = store.getQuestion(id);
      if (question?.state === 'open') return undefined;
      if (question?.state !== 'answered' || question.answeredBy !== 'button') return null;
      const answer = [question.answer].flat().join('\n');
      return answer === CODEX_SETUP_APPROVE ? true : answer === CODEX_SETUP_DECLINE ? false : null;
    },
    retire: settle,
  };
}
