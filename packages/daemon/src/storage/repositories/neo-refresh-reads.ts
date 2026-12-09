import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import type { NeoProject } from '@hyperneo/shared/types/neo-context';
import { NeoConversationWakeRepository } from './neo-conversation-wake-repository.ts';
import { NeoMatterRepository } from './neo-matter-repository.ts';
import { NeoRepository } from './neo-repository.ts';

type Store = Pick<
  NeoMatterRepository,
  'getQuestion' | 'listCheckable' | 'todoCards' | 'unappliedArchiveCards' | 'questionAnswers'
>;

export const readAnswerDelivery = (store: Store, questionId?: string) => ({
  cards: questionId
    ? [store.getQuestion(questionId)]
    : [
        ...store.listCheckable().flatMap((todo) => store.todoCards(todo)),
        ...store.unappliedArchiveCards(),
      ],
  pending: store.questionAnswers
    .pending(questionId)
    .map((route) => ({ route, card: store.getQuestion(route.questionId) })),
});

export type AnswerDeliveryReads = ReturnType<typeof readAnswerDelivery>;

export const neoAnswerDeliveryReads = defineDbOp({
  name: 'neo.answerDeliveryReads',
  mode: 'read',
  run: (db: Database, { questionId }: { questionId?: string }) =>
    readAnswerDelivery(new NeoMatterRepository(db), questionId),
});

export const neoProjectAliasReads = defineDbOp({
  name: 'neo.projectAliasReads',
  mode: 'read',
  run: (db: Database, { projects, ids }: { projects: NeoProject[]; ids: string[] }) => {
    const repo = new NeoRepository(db);
    return Object.fromEntries(ids.map((id) => [id, repo.workspaceAliases(id, projects)]));
  },
});

export const neoWakeReads = defineDbOp({
  name: 'neo.wakeReads',
  mode: 'read',
  run: (db: Database, { conversationId, limit }: { conversationId: string; limit: number }) =>
    new NeoConversationWakeRepository(db).latest(conversationId, limit),
});
