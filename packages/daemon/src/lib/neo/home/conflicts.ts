import type { NeoAskTodoRepository } from '../../../storage/repositories/neo-ask-todo-repository.ts';
import { neoDerivedId } from '../derived-id.ts';
import { openHumanCard } from '../human-card.ts';
import { homeConflictBinding, recordedHomeChoice } from './conflict-binding.ts';
import type { HomeSavePlan } from './save.ts';

export type HomeConflict = { id: string; text: string; document: string };
export type HomeFailure = {
  ok: false;
  reason: string;
  questionId?: string;
  conflict?: HomeConflict;
};

export function reportHomeConflict<T extends { ok: boolean }>(
  result: T & { conflict?: HomeConflict },
  store: NeoAskTodoRepository,
  sessionId: string | undefined
): T & { questionId?: string } {
  const { conflict, ...receipt } = result;
  if (!conflict || !sessionId) return receipt as T;
  const questionId = neoDerivedId(`home-conflict-question:${conflict.id}`);
  const existing = store.getQuestion(questionId);
  if (existing) {
    const choice = recordedHomeChoice(existing);
    if (
      existing.answeredBy === 'chat' &&
      existing.options &&
      store.getAsk(existing.askId)?.sessionId === sessionId
    )
      store.reopenChatApproval(existing, choice ? [choice] : existing.options, Date.now());
  } else {
    const askId = neoDerivedId(`home-conflict-ask:${conflict.id}`);
    if (!store.getAsk(askId))
      store.openAsk({
        id: askId,
        projectId: null,
        sessionId,
        originMessageId: null,
        title: 'Resolve Neo home sync conflict',
        request: 'Review both preserved versions before proposing a resolution.',
        createdAt: Date.now(),
      });
    openHumanCard(
      store,
      questionId,
      askId,
      {
        text: conflict.text,
        document: conflict.document,
        kind: 'choice',
        options: ['Keep local', 'Use remote', 'Review together'],
        multiple: false,
        noLabel: null,
        yesLabel: null,
      },
      Date.now()
    );
  }
  return { ...receipt, questionId } as T & { questionId: string };
}

export function requireHomeChoice(
  input: HomeSavePlan,
  store: NeoAskTodoRepository,
  sessionId: string | undefined,
  root: string
): { value: HomeSavePlan } | { reason: HomeFailure } {
  if (!input.conflictQuestionId) return { value: input };
  const question = store.getQuestion(input.conflictQuestionId);
  const choice = question && recordedHomeChoice(question);
  if (
    !question ||
    question.state !== 'answered' ||
    question.kind !== 'choice' ||
    question.answeredAt === null ||
    !sessionId ||
    store.getAsk(question.askId)?.sessionId !== sessionId ||
    !choice
  )
    return {
      reason: {
        ok: false,
        reason:
          'human_choice_required: record the root-Neo question’s human Keep local or Use remote answer first; Review together needs further review.',
      },
    };
  const bound = homeConflictBinding(question, root);
  if (!bound || !question.document?.includes(`File: ${JSON.stringify(input.path)}\n`))
    return {
      reason: {
        ok: false,
        reason: 'human_choice_required: question does not bind this home conflict.',
      },
    };
  if (question.answeredBy !== 'button') {
    if (question.answeredBy === 'chat') store.reopenChatApproval(question, [choice], Date.now());
    return {
      reason: {
        ok: false,
        reason: 'human_choice_required: use the button to confirm the recorded version choice.',
        questionId: question.id,
      },
    };
  }
  return {
    value: {
      ...input,
      resolution: {
        questionId: question.id,
        revision: choice === 'Keep local' ? bound.local : bound.remote,
      },
    },
  };
}
