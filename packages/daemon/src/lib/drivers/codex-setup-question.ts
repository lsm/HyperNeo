import type { NeoQuestion, NeoStatusCode } from '@hyperneo/shared/types/neo-ask';
import { choiceCard, openHumanCard } from '../neo/human-card.ts';
import type { NeoAskTodoRepository } from '../../storage/repositories/neo-ask-todo-repository.ts';

export const NEO_CODEX_SETUP = 'codex-setup';

const approve = 'Set up Codex';
const decline = 'Keep current setup';
const text =
  'HyperNeo can share the Codex app server. Setup restarts Codex Desktop and may restart its managed server. Restarting Desktop interrupts any work in its private server. HyperNeo waits for managed turns, but a turn started from Desktop or phone during the cutover may still be interrupted. Set up the shared server?';

export function codexSetupCodes(question: Pick<NeoQuestion, 'text' | 'options'>): {
  textCodes?: NeoStatusCode[];
  optionCodes?: NeoStatusCode[];
} {
  return {
    ...(question.text === text ? { textCodes: [{ code: 'question.codexSetup', params: {} }] } : {}),
    ...(question.options?.join('\n') === `${approve}\n${decline}`
      ? {
          optionCodes: [
            { code: 'question.codexSetupApprove', params: {} },
            { code: 'question.codexSetupKeep', params: {} },
          ],
        }
      : {}),
  };
}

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
      openHumanCard(
        store,
        id,
        { sessionId },
        { ...choiceCard(text, [approve, decline]), cause: NEO_CODEX_SETUP },
        Date.now()
      );
    },
    answer(id: string) {
      const question = store.getQuestion(id);
      if (question?.state === 'open') return undefined;
      if (question?.state !== 'answered' || question.answeredBy !== 'button') return null;
      const answer = [question.answer].flat().join('\n');
      return answer === approve ? true : answer === decline ? false : null;
    },
    retire: settle,
  };
}
