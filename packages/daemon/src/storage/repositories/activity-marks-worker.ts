import superpipe, { type PipelineAPI } from 'superpipe';
import type { WorkRef } from '../../lib/drivers/types.ts';
import type { Database } from '../sqlite-compat.ts';

export const ACTIVITY_MARK_KINDS = ['desktop', 'goal', 'schedule'] as const;

type Mark = { key: string; at: number } & (
  | { kind: 'desktop' | 'goal'; owner?: never }
  | { kind: 'schedule'; owner: WorkRef }
);

/** @public */
export const markActivity = (superpipe({})('work.activity.mark') as PipelineAPI)
  .input(['db', 'mark'])
  .pipe(
    (db: Database, { kind, key, owner, at }: Mark) => {
      db.prepare(`INSERT INTO activity_marks (kind, key, owner, change_seq, at)
        VALUES (?, ?, ?, (SELECT COALESCE(MAX(change_seq), 0) + 1 FROM activity_marks), ?)
        ON CONFLICT (kind, key) DO UPDATE SET
          owner = excluded.owner, change_seq = excluded.change_seq, at = excluded.at`).run(
        kind,
        key,
        owner ? JSON.stringify(owner) : null,
        at
      );
    },
    ['db', 'mark'],
    'done'
  )
  .end('done') as (db: Database, mark: Mark) => void;

export function markGoalActivity(db: Database, key: string, at = Date.now()): void {
  markActivity(db, { kind: 'goal', key, at });
}
