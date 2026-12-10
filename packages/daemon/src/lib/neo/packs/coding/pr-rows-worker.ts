import { defineRepositoryOp } from '../../../../storage/db-gateway/db-op.ts';
import type { Database } from '../../../../storage/sqlite-compat.ts';
import { CodingPrLedgerRepository } from './pr-ledger.ts';

class CodingPrRows {
  constructor(private readonly db: Database) {}

  snapshot(repos: readonly string[] | null, now: number, todoIds: readonly string[]) {
    const claims = this.db
      .prepare(
        `SELECT p.todo_id AS todoId, json_extract(pr.value, '$.url') AS url,
                json_extract(pr.value, '$.state') AS state
           FROM json_each(?) id
           JOIN pack_coding_todo_prs p ON p.todo_id = id.value
           JOIN json_each(p.prs_json) pr
          ORDER BY id.key, pr.key`
      )
      .all(JSON.stringify(todoIds)) as { todoId: string; url: string; state: string | null }[];
    return new CodingPrLedgerRepository(this.db).snapshot(repos, now, claims);
  }
}

export const codingPrRowReads = defineRepositoryOp('coding.pr.rows', 'read', CodingPrRows, [
  'snapshot',
]);
