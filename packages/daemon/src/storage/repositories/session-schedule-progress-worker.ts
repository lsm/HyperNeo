import { createHash } from 'node:crypto';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { Database } from '../sqlite-compat.ts';
import { reminderOwner } from './activity-marks-worker.ts';
import { JobQueueRepository } from './job-queue-repository.ts';
import { NeoRepository } from './neo-repository.ts';
import { type SessionSchedule, SessionScheduleRepository } from './session-schedule-repository.ts';

class SessionScheduleProgress {
  constructor(private readonly db: Database) {}

  facts(kind: 'reminder' | 'self_wake', id: string) {
    const row = new SessionScheduleRepository(this.db).getBySource(kind, id);
    return row ? { digest: kind, summary: row.note ?? '' } : null;
  }

  list(target?: SessionSchedule['target']): SessionSchedule[] {
    return new SessionScheduleRepository(this.db).list(target);
  }

  listOwned(sessionId: string): SessionSchedule[] {
    return new SessionScheduleRepository(this.db).list(undefined, { owner: sessionId });
  }

  private currentSession() {
    const neo = new NeoRepository(this.db);
    const id = neo.readConversationId();
    return id === null ? neo.defaultBinding()?.sessionId : `neo:${id}`;
  }

  currentReminders() {
    const current = this.currentSession();
    return { current, rows: current ? this.listOwned(current) : [] };
  }

  selfWakes(target: SessionSchedule['target']): SessionSchedule[] {
    return new SessionScheduleRepository(this.db).list(target, 'self_wake');
  }

  get(id: string) {
    return new SessionScheduleRepository(this.db).get(id);
  }

  dispatchCurrent(id: string, jobId: string, claimToken: string | null) {
    const schedule = this.get(id);
    if (schedule?.status !== 'active' || schedule.pendingJobId !== jobId) return false;
    const jobs = new JobQueueRepository(this.db);
    return claimToken === null
      ? jobs.getJob(jobId)?.status === 'pending'
      : jobs.isClaimCurrent(jobId, claimToken);
  }

  access(id: string) {
    const schedule = this.get(id);
    const owner = schedule ? reminderOwner(schedule) : undefined;
    return {
      reminder: schedule?.sourceKind === 'reminder',
      owner,
      current: owner ? this.currentSession() : undefined,
      schedule,
    };
  }

  runs(id: string, limit: number) {
    const { schedule, ...access } = this.access(id);
    return {
      ...access,
      history: schedule ? new SessionScheduleRepository(this.db).listRuns(id, limit) : null,
    };
  }

  candidates(sessionId?: string): SessionSchedule[] {
    return new SessionScheduleRepository(this.db).list(
      sessionId ? { adapter: 'hyperneo', id: sessionId } : undefined,
      'progress'
    );
  }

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
  [
    'digest',
    'candidates',
    'facts',
    'list',
    'listOwned',
    'currentReminders',
    'dispatchCurrent',
    'access',
    'runs',
    'selfWakes',
    'get',
  ],
  ['digest', 'candidates', 'facts']
);
