import type { MergePreview } from './merge-preview.ts';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import { defineRepositoryOp } from '../../../../storage/db-gateway/db-op.ts';
import { NeoMatterRepository } from '../../../../storage/repositories/neo-matter-repository.ts';
import { openDaemonCard } from '../../daemon-card-write.ts';
import type { CodingDaemonMergeFacts } from './daemon-merge-gates.ts';
import {
  codingMergeSignoffCard,
  codingMergeSignoffHeldBack,
  codingMergeSignoffId,
  planCodingMergeSignoff,
} from './merge-signoff.ts';
import type { CodingMergePolicy } from './pr-ledger.ts';
import { codingPrKey } from './pr-key.ts';
import { codingSystemCards } from './system-cards.ts';
import { CodingTodoPrRepository } from './todo-prs.ts';

class CodingMergeSignoffRepository {
  constructor(private readonly db: Database) {}

  ask(
    url: string,
    facts: Extract<CodingDaemonMergeFacts, { ok: true }>,
    policy: CodingMergePolicy,
    preview?: MergePreview
  ): boolean {
    const key = codingPrKey(url) ?? url;
    const scopes = new CodingTodoPrRepository(this.db).mergeCardReceipts(key, facts.head);
    if (!scopes.length || new Set(scopes.map(({ askId }) => askId)).size !== 1) return false;
    const store = new NeoMatterRepository(this.db);
    const id = codingMergeSignoffId(key, facts.head);
    const plan = planCodingMergeSignoff(store.getQuestion(id), () =>
      codingMergeSignoffHeldBack(
        key,
        scopes.flatMap(({ todoId }) => store.getTodo(todoId) ?? []),
        store.listQuestions(scopes[0].askId)
      )
    );
    if (plan !== 'open') return plan === 'waiting';
    openDaemonCard(
      store,
      id,
      scopes[0].askId,
      codingMergeSignoffCard(
        key,
        facts,
        scopes[0],
        policy,
        preview?.askId === scopes[0].askId ? preview : undefined
      ),
      Date.now(),
      [{ systemCards: codingSystemCards }]
    );
    return true;
  }
}

export const codingMergeSignoffWrites = defineRepositoryOp(
  'coding.mergeSignoffWrites',
  'write',
  CodingMergeSignoffRepository,
  ['ask']
);
