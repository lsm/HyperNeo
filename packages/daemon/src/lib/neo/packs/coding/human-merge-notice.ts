import superpipe, { type PipelineAPI } from 'superpipe';
import { defineDbOp } from '../../../../storage/db-gateway/db-op.ts';
import type { DbGateway } from '../../../../storage/db-gateway/db-gateway.ts';
import { neoDerivedId } from '../../derived-id.ts';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import { NeoRepository } from '../../../../storage/repositories/neo-repository.ts';
import { NeoPublicationRepository } from '../../../../storage/repositories/neo-publication-repository.ts';
import type { CodingLedgerRow } from './pr-ledger.ts';

export function codingHumanHandoffs(db: Database, rows: readonly CodingLedgerRow[]) {
  const conversation = new NeoRepository(db).readConversationId();
  const publications = new NeoPublicationRepository(db);
  return conversation
    ? rows.filter((row) => {
        const url =
          `https://${process.env.GH_HOST ?? 'github.com'}/${row.repo}/pull/${row.number}`.toLowerCase();
        return publications.get(conversation, neoDerivedId(`coding-no-checks:${url}:${row.head}`));
      })
    : [];
}

export const codingHumanMergeNotice = defineDbOp({
  name: 'coding.humanMergeNotice',
  mode: 'write',
  run(db, { key, text }: { key: string; text: string }) {
    const conversationId = new NeoRepository(db).conversationId();
    if (!conversationId) return null;
    return new NeoPublicationRepository(db).append({
      conversationId,
      publicationId: neoDerivedId(key),
      shortText: text,
      fullText: text,
      links: [],
    });
  },
});

type Delivery = {
  gateway: DbGateway;
  notify(conversation: string): void;
};
export const publishCodingHumanMerge = (superpipe({})('coding.publish-human-merge') as PipelineAPI)
  .input(['delivery', 'key', 'text'])
  .pipe(
    async (delivery: Delivery, key: string, text: string) => {
      const receipt = await delivery.gateway.run(codingHumanMergeNotice, { key, text });
      if (!receipt?.accepted) return false;
      if (receipt.created) delivery.notify(receipt.publication.conversationId);
      return true;
    },
    ['delivery', 'key', 'text'],
    'accepted'
  )
  .endAsync('accepted') as (delivery: Delivery, key: string, text: string) => Promise<boolean>;
