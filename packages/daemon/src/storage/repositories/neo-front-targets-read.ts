import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { NeoRepository } from './neo-repository.ts';

class NeoFrontTargetsReader {
  private readonly repo: NeoRepository;

  constructor(db: Database) {
    this.repo = new NeoRepository(db);
  }

  targets() {
    return {
      conversation: this.repo.readConversationId(),
      defaultSessionId: this.repo.defaultBinding()?.sessionId,
    };
  }
}

export const neoFrontTargetsReads = defineRepositoryOp(
  'neo.frontTargetsRead',
  'read',
  NeoFrontTargetsReader,
  ['targets'] as const
);
