import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import { gatewayFor } from '../../../../storage/db-gateway/db-gateway.ts';
import { defineRepositoryOp } from '../../../../storage/db-gateway/db-op.ts';
import {
  NeoAskTodoRepository,
  type NeoQuestionDraft,
} from '../../../../storage/repositories/neo-ask-todo-repository.ts';
import { openDaemonCard } from '../../daemon-card-write.ts';
import { codingAsksAbout } from './merge-signoff.ts';
import { codingPrKey } from './pr-key.ts';
import { codingPrAdriftSystemCards } from './pr-adrift-card.ts';

class AdriftCardWriter {
  private readonly store: NeoAskTodoRepository;

  constructor(db: Database) {
    this.store = new NeoAskTodoRepository(db);
  }

  open(id: string, url: string, sessionId: string, draft: NeoQuestionDraft, now: number) {
    if (this.store.getQuestion(id)) return;
    const key = codingPrKey(url) ?? url;
    if (this.store.openQuestionChecks().some(({ question }) => codingAsksAbout(question, key)))
      return;
    openDaemonCard(this.store, id, { sessionId }, draft, now, [
      { systemCards: codingPrAdriftSystemCards },
    ]);
  }

  retire(card: NeoQuestion, now: number) {
    this.store.retireQuestion(card, 'Someone took the pull request, or it closed.', null, now);
  }
}

export const codingAdriftCardWrites = defineRepositoryOp(
  'coding.adriftCardWrites',
  'write',
  AdriftCardWriter,
  ['open', 'retire']
);

export type CodingPrAdriftCards = ReturnType<typeof codingPrAdriftCards>;

export const codingPrAdriftCards = (db: Database) => {
  const store = new NeoAskTodoRepository(db);
  const gateway = gatewayFor(db);
  return {
    read: (id: string) => store.read('getQuestion', id),
    open: (id: string, url: string, sessionId: string, draft: NeoQuestionDraft, now: number) =>
      gateway.call(codingAdriftCardWrites, 'open', id, url, sessionId, draft, now),
    retire: (card: NeoQuestion, now: number) =>
      gateway.call(codingAdriftCardWrites, 'retire', card, now),
  };
};
