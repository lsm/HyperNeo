import type { NeoHomeConflictSubject } from '@hyperneo/shared/types/neo-ask';
import type { NeoAskTodoRepository } from '../../../storage/repositories/neo-ask-todo-repository.ts';
import { neoDerivedId } from '../derived-id.ts';
import { openDaemonCard } from '../daemon-card-write.ts';
import {
  HOME_CONFLICT_OPTIONS,
  NEO_HOME_CONFLICT,
  homeConflictBinding,
  homeConflictText,
  recordedHomeChoice,
} from './conflict-binding.ts';
import type { HomeSavePlan } from './save.ts';

export type HomeConflict = { id: string; subject: NeoHomeConflictSubject; document: string };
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
      store.questionOwner(existing) === sessionId
    )
      store.reopenChatApproval(existing, choice ? [choice] : existing.options, Date.now());
  } else {
    openDaemonCard(
      store,
      questionId,
      { sessionId },
      {
        text: homeConflictText(conflict.subject),
        document: conflict.document,
        subject: conflict.subject,
        cause: NEO_HOME_CONFLICT,
        kind: 'choice',
        options: HOME_CONFLICT_OPTIONS,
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
    store.questionOwner(question) !== sessionId ||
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
  if (!bound || !bound.paths.includes(input.path))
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
