import type { NeoAsk, NeoReplyTo, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import type { NeoMatterRepository } from '../../storage/repositories/neo-matter-repository.ts';

export type NeoReply = {
  replyTo: NeoReplyTo;
  ask: NeoAsk | null;
  question: ReturnType<NeoMatterRepository['getQuestion']>;
  owner?: string | null;
  todo: NeoTodo | null;
};

export function readNeoReply(
  replyTo: NeoReplyTo | undefined,
  store: Pick<NeoMatterRepository, 'getMatter' | 'getQuestion' | 'getTodo' | 'questionOwner'>
): NeoReply | null {
  if (!replyTo) return null;
  const question = replyTo.kind === 'question' ? store.getQuestion(replyTo.id) : null;
  const todo = replyTo.kind === 'todo' ? store.getTodo(replyTo.id) : null;
  const askId = replyTo.kind === 'ask' ? replyTo.id : (question?.askId ?? todo?.askId);
  return {
    replyTo,
    question,
    todo,
    ask: askId ? store.getMatter(askId) : null,
    ...(question?.sessionId !== undefined ? { owner: store.questionOwner(question) } : {}),
  };
}
