import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';

class NeoHeldCardsReader {
  constructor(private readonly db: Database) {}

  countHeldBefore(before: number): number {
    return (
      this.db
        .prepare("SELECT COUNT(*) AS n FROM neo_questions WHERE state = 'open' AND held_at <= ?")
        .get(before) as { n: number }
    ).n;
  }
}

export const neoHeldCardsReads = defineRepositoryOp(
  'neo.heldCardsRead',
  'read',
  NeoHeldCardsReader,
  ['countHeldBefore'] as const
);
