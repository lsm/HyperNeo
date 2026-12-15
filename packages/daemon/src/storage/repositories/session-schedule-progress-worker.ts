import { createHash } from 'node:crypto';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { type SessionSchedule, SessionScheduleRepository } from './session-schedule-repository.ts';

class SessionScheduleProgress {
  constructor(private readonly db: Database) {}

  digest(schedule: SessionSchedule, facts: string | null): string | null {
    const progress = new SessionScheduleRepository(this.db).progressKey(schedule);
    return (
      progress &&
      createHash('sha256')
        .update(JSON.stringify([facts, progress]))
        .digest('hex')
    );
  }
}

export const sessionScheduleProgressReads = defineRepositoryOp(
  'sessionSchedule.progressReads',
  'read',
  SessionScheduleProgress,
  ['digest'],
  ['digest']
);
