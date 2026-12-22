import { sessionScheduleProgressReads } from './session-schedule-progress-worker.ts';
import { isDeepStrictEqual } from 'node:util';
import { NeoRepository } from './neo-repository.ts';
import { reminderOwner } from './activity-marks-worker.ts';
import { nextScheduleRun, requireNextRun } from '../../lib/scheduler/session-schedule-cadence.ts';
import { SESSION_SCHEDULE_FIRE } from '../../lib/job-queue-constants.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { ReactiveDatabase } from '../reactive-database.ts';
import type { Database } from '../sqlite-compat.ts';
import { JobQueueRepository } from './job-queue-repository.ts';
import {
  type NewSessionSchedule,
  type SessionSchedule,
  SessionScheduleRepository,
} from './session-schedule-repository.ts';

export class SessionScheduleCreator {
  constructor(
    private readonly db: Database,
    private readonly changes?: Pick<ReactiveDatabase, 'notifyChange'>
  ) {}

  journal(
    input: {
      owner: string;
      goalId: string;
      requestId: string;
      title: string;
      cadence: Exclude<SessionSchedule['cadence'], { kind: 'once' }>;
      dates: number[];
      previewAt: number;
    },
    now = Date.now()
  ) {
    const { owner, goalId, title, cadence, requestId, dates, previewAt } = input;
    const reads = new sessionScheduleProgressReads.Repository(this.db);
    if (reads.directOwner() !== owner) return { ok: false as const, reason: 'owner_changed' };
    if (reads.journalTitle(owner, goalId) !== title)
      return { ok: false as const, reason: 'source_changed' };
    return this.savePlan({ owner, requestId, note: title, cadence, previewAt }, now, goalId, dates);
  }

  direct(
    input: {
      owner: string;
      requestId: string;
      note: string;
      cadence: SessionSchedule['cadence'];
      previewAt: number;
      revision?: {
        edit: Parameters<SessionScheduleRepository['editable']>[1];
        next: number;
      };
    },
    now = Date.now()
  ) {
    const { owner, note, cadence, previewAt } = input;
    const current = new NeoRepository(this.db).readConversationId();
    if (!current || owner !== 'neo:' + current)
      return { ok: false as const, reason: 'owner_changed' };
    const schedules = new SessionScheduleRepository(this.db, this.changes);
    if (input.revision) {
      const { edit, next } = input.revision;
      const previous = schedules.editable(owner, edit);
      const jobs = new JobQueueRepository(this.db);
      const job = jobs.getJob(edit.pendingJobId);
      if (
        !previous ||
        previous.next <= now ||
        previewAt > now ||
        next <= now ||
        job?.queue !== SESSION_SCHEDULE_FIRE ||
        job.payload.scheduleId !== edit.scheduleId ||
        job.runAt !== previous.next ||
        !jobs.reschedulePending(job.id, next, null)
      )
        return { ok: false as const, reason: 'refresh_reminder' };
      if (!schedules.reviseDirect(edit.scheduleId, note, cadence, next, now))
        throw new Error('Reminder lost its revision');
      return { ok: true as const, created: false, schedule: schedules.get(edit.scheduleId)! };
    }
    return this.savePlan(input, now);
  }

  private savePlan(
    { owner, requestId, note, cadence, previewAt }: Parameters<SessionScheduleCreator['direct']>[0],
    now: number,
    goalId?: string,
    dates?: number[]
  ) {
    const schedules = new SessionScheduleRepository(this.db, this.changes);
    const sourceKind = goalId ? 'goal_journal_check' : 'direct_reminder';
    const sourceId = JSON.stringify([goalId ?? owner, requestId]);
    const existing = schedules.getBySource(sourceKind, sourceId);
    if (existing) {
      if (
        reminderOwner(existing) !== owner ||
        existing.note !== note ||
        !isDeepStrictEqual(existing.cadence, cadence)
      )
        return { ok: false as const, reason: 'request_conflict' };
      return { ok: true as const, created: false, schedule: existing };
    }
    const next = nextScheduleRun(cadence, previewAt, sourceKind);
    if (
      previewAt > now ||
      next === null ||
      next <= now ||
      (dates && (next !== dates[0] || nextScheduleRun(cadence, next, sourceKind) !== dates[1]))
    )
      return { ok: false as const, reason: 'preview_expired' };
    const plan = {
      sourceKind,
      sourceId,
      note,
      cadence,
      nudgeEvery: 1,
      target: { adapter: 'hyperneo', id: owner },
      createdBySession: owner,
    };
    return { ok: true as const, ...this.enqueue(schedules, plan, next, now) };
  }

  create(input: NewSessionSchedule, now: number): SessionSchedule {
    return this.createWithStatus(input, now).schedule;
  }

  createWithStatus(input: NewSessionSchedule, now: number) {
    const schedules = new SessionScheduleRepository(this.db, this.changes);
    const existing = schedules.getBySource(input.sourceKind, input.sourceId);
    if (existing) return { created: false, schedule: existing };
    const nextRunAt = requireNextRun(input.cadence, now, input.sourceKind);
    return this.enqueue(schedules, input, nextRunAt, now);
  }

  private enqueue(
    schedules: SessionScheduleRepository,
    input: NewSessionSchedule,
    nextRunAt: number,
    now: number
  ) {
    const created = schedules.create(input, nextRunAt, now);
    const job = new JobQueueRepository(this.db).enqueue({
      queue: SESSION_SCHEDULE_FIRE,
      payload: { scheduleId: created.id },
      runAt: nextRunAt,
    });
    if (!schedules.setPending(created.id, null, job.id, nextRunAt))
      throw new Error('Schedule lost its pending job');
    return { created: true, schedule: schedules.get(created.id) as SessionSchedule };
  }
}

export const sessionScheduleCreateWrites = defineRepositoryOp(
  'session.schedule.create.write',
  'write',
  SessionScheduleCreator,
  ['create', 'createWithStatus', 'direct', 'journal'] as const
);
