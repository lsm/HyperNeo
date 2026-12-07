import { createHash } from 'node:crypto';
import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import type { NeoAskTodoRepository } from '../../../storage/repositories/neo-ask-todo-repository.ts';
import type { HomeFailure } from './conflicts.ts';
import {
  type HomeSaveInput,
  type HomeSavePlan,
  isVisibleHomeProposal,
  requireHomeSave,
} from './save.ts';

const isProtectedDocument = (path: string) =>
  ['direction.md', 'mandate.md'].includes(path.split('/').at(-1)!.toLowerCase());

export function homeConfirmationOption(question: NeoQuestion) {
  return question.kind === 'choice' &&
    question.options?.length === 1 &&
    question.confirm &&
    isProtectedDocument(question.confirm.path) &&
    isVisibleHomeProposal(question.text, question.confirm)
    ? question.options[0]
    : null;
}

export function requireHomeConfirmation(
  input: HomeSaveInput,
  store: NeoAskTodoRepository,
  sessionId: string | undefined
): { value: HomeSavePlan } | { reason: HomeFailure } {
  if (!isProtectedDocument(input.path)) return { value: input };
  const question = store.getQuestion(input.questionId ?? '');
  const option = question && homeConfirmationOption(question);
  const confirm = question?.confirm;
  const sha256 = createHash('sha256').update(input.content, 'utf8').digest('hex');
  if (
    !question ||
    question.state !== 'answered' ||
    !option ||
    [question.answer].flat().join('\n') !== option ||
    question.answeredAt === null ||
    !sessionId ||
    store.getMatter(question.askId)?.sessionId !== sessionId ||
    !confirm ||
    confirm.path !== input.path ||
    confirm.sha256 !== sha256
  )
    return {
      reason: {
        ok: false as const,
        reason:
          'confirmation_required: provide the human confirmation of a root-Neo question bound to this exact path and content SHA-256.',
      },
    };
  if (question.answeredBy !== 'button') {
    if (question.answeredBy === 'chat') store.reopenChatApproval(question, [option], Date.now());
    return {
      reason: {
        ok: false,
        reason: 'confirmation_required: use the button to confirm the protected document.',
        questionId: question.id,
      },
    };
  }
  const entry = `\n## ${new Date(question.answeredAt).toISOString()}\n\n${input.message}\n\nPath: ${input.path}\nSHA-256: ${sha256}\nConfirmed by human: question ${question.id}\n\n${question.text}\n`;
  const content = requireHomeSave({ ...input, content: entry }, false);
  return content.reason
    ? content
    : { value: { ...input, confirmation: { questionId: question.id, entry } } };
}
