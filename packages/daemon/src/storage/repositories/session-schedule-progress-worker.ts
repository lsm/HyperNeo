import { ownerOnlySchedule } from '../../lib/scheduler/session-schedule-cadence.ts';
import { SessionGoalRepository } from './session-goal-repository.ts';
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
    return new SessionScheduleRepository(this.db)
      .list(target)
      .filter((row) => !ownerOnlySchedule(row.sourceKind));
  }

  listOwned(sessionId: string): SessionSchedule[] {
    return new SessionScheduleRepository(this.db).list(undefined, { owner: sessionId });
  }

  private currentSession() {
    const neo = new NeoRepository(this.db);
    const id = neo.readConversationId();
    return id === null ? neo.defaultBinding()?.sessionId : `neo:${id}`;
  }

  directOwner() {
    const id = new NeoRepository(this.db).readConversationId();
    return id ? 'neo:' + id : null;
  }

  journalTitle(owner: string, goalId: string) {
    if (owner !== this.directOwner()) return null;
    const goal = new SessionGoalRepository(this.db).get(goalId);
    return goal?.ownerSessionId === owner ? goal.title : null;
  }

  editable(owner: string, edit: Parameters<SessionScheduleRepository['editable']>[1]) {
    return this.directOwner() === owner
      ? new SessionScheduleRepository(this.db).editable(owner, edit)
      : null;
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
    return new SessionScheduleRepository(this.db).dispatchCurrent(
      new JobQueueRepository(this.db),
      id,
      jobId,
      claimToken
    );
  }

  access(id: string) {
    const row = this.get(id);
    const owner = row ? reminderOwner(row) : undefined;
    const schedule = row && ownerOnlySchedule(row.sourceKind) && !owner ? null : row;
    return {
      reminder:
        schedule !== null &&
        (schedule.sourceKind === 'reminder' || ownerOnlySchedule(schedule.sourceKind)),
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
    'directOwner',
    'editable',
    'journalTitle',
    'dispatchCurrent',
    'access',
    'runs',
    'selfWakes',
    'get',
  ],
  ['digest', 'candidates', 'facts']
);
