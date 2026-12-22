import { ownerOnlySchedule } from '../../lib/scheduler/session-schedule-cadence.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import type { SessionSchedule } from '@hyperneo/shared/types/session-schedule';
import { gatewayFor } from '../db-gateway/db-gateway.ts';
import { defineDbOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';

export const ACTIVITY_MARK_KINDS = ['desktop', 'goal', 'schedule'] as const;

type ScheduleIdentity = Pick<SessionSchedule, 'target' | 'sourceKind' | 'createdBySession'>;

type Mark = { key: string; at: number } & (
  | { kind: 'desktop' | 'goal' }
  | {
      kind: 'schedule';
      schedule: ScheduleIdentity;
    }
);

export function reminderOwner({ sourceKind, createdBySession, target }: ScheduleIdentity) {
  const local = target.adapter === 'hyperneo' && target.daemon === undefined;
  if (ownerOnlySchedule(sourceKind))
    return local && createdBySession === target.id && /^neo:[^:\s]+$/.test(target.id)
      ? target.id
      : undefined;
  const session = createdBySession ?? (local ? target.id : undefined);
  return sourceKind === 'reminder' && session && /^neo:[^:\s]+$/.test(session)
    ? session
    : undefined;
}

function activityOwner(mark: Mark) {
  if (mark.kind !== 'schedule') return null;
  return JSON.stringify({ ...mark.schedule.target, ownerSessionId: reminderOwner(mark.schedule) });
}

/** @public */
export const markActivity = (superpipe({})('work.activity.mark') as PipelineAPI)
  .input(['db', 'mark'])
  .pipe(activityOwner, 'mark', 'owner')
  .pipe(
    (db: Database, { kind, key, at }: Mark, owner: string | null) => {
      db.prepare(`INSERT INTO activity_marks (kind, key, owner, change_seq, at)
        VALUES (?, ?, ?, (SELECT COALESCE(MAX(change_seq), 0) + 1 FROM activity_marks), ?)
        ON CONFLICT (kind, key) DO UPDATE SET
          owner = excluded.owner, change_seq = excluded.change_seq, at = excluded.at`).run(
        kind,
        key,
        owner ?? null,
        at
      );
    },
    ['db', 'mark', 'owner'],
    'done'
  )
  .end('done') as (db: Database, mark: Mark) => void;

export const markDesktopWorkers = defineDbOp<{ workers: string[]; at: number }, void>({
  name: 'work.activity.markDesktop',
  mode: 'write',
  run: (db, { workers, at }, changes) => {
    for (const key of workers) markActivity(db, { kind: 'desktop', key, at });
    if (workers.length) changes.notifyChange('activity_marks');
  },
});

export const recordDesktopMarks = (db: Database, workers: string[], at: number) =>
  workers.length ? gatewayFor(db).run(markDesktopWorkers, { workers, at }) : undefined;

export function markGoalActivity(db: Database, key: string, at = Date.now()): void {
  markActivity(db, { kind: 'goal', key, at });
}
