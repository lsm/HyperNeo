import type { NeoQuestionActionResult } from '@hyperneo/shared/types/neo-ask';
import superpipe, { type PipelineAPI } from 'superpipe';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';

type Claim = 'pending' | { refused: string };
type CardActionWrite =
  | { kind: 'claim'; id: string; now: number; outcome: Claim }
  | { kind: 'finish'; id: string; outcome: NeoQuestionActionResult }
  | { kind: 'recover' };

function cardActionUpdate(write: CardActionWrite) {
  switch (write.kind) {
    case 'claim':
      return {
        sql: `UPDATE neo_questions SET actions_applied_at = ?,
          action_json = json_set(action_json, '$.outcome', json(?))
          WHERE id = ? AND state = 'answered' AND answered_by = 'button'
            AND actions_applied_at IS NULL AND action_json IS NOT NULL`,
        args: [write.now, JSON.stringify(write.outcome), write.id],
      };
    case 'finish':
      return {
        sql: `UPDATE neo_questions SET action_json = json_set(action_json, '$.outcome', json(?))
          WHERE id = ? AND actions_applied_at IS NOT NULL
            AND json_extract(action_json, '$.outcome') = 'pending'`,
        args: [JSON.stringify(write.outcome), write.id],
      };
    case 'recover':
      return {
        sql: `UPDATE neo_questions SET action_json = json_set(action_json, '$.outcome', json(?))
          WHERE actions_applied_at IS NOT NULL AND json_extract(action_json, '$.outcome') = 'pending'`,
        args: [JSON.stringify({ unknown: 'Daemon restarted before recording the outcome.' })],
      };
  }
}

const writeCardAction = (superpipe({})('neo.question.writeActionOutcome') as PipelineAPI)
  .input(['db', 'write'])
  .pipe(cardActionUpdate, 'write', 'update')
  .pipe(
    (db: Database, { sql, args }: ReturnType<typeof cardActionUpdate>) =>
      db.prepare(sql).run(...args).changes,
    ['db', 'update'],
    'changes'
  )
  .end('changes') as (db: Database, write: CardActionWrite) => number;

class NeoCardActionRepository {
  constructor(private readonly db: Database) {}

  claimCardAction(id: string, now: number, outcome: Claim): boolean {
    return writeCardAction(this.db, { kind: 'claim', id, now, outcome }) === 1;
  }

  finishCardAction(id: string, outcome: NeoQuestionActionResult): void {
    writeCardAction(this.db, { kind: 'finish', id, outcome });
  }

  recoverCardActions(): void {
    writeCardAction(this.db, { kind: 'recover' });
  }
}

export const neoCardActionWrites = defineRepositoryOp(
  'neo.cardActionWrites',
  'write',
  NeoCardActionRepository,
  ['claimCardAction', 'finishCardAction', 'recoverCardActions']
);
