import { reminderTitle, scheduledMatterId } from '../../lib/scheduler/scheduled-task.ts';
import { NeoMatterRepository } from './neo-matter-repository.ts';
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

  direct(
    input: {
      owner: string;
      task?: true;
      requestId: string;
      note: string;
      cadence: SessionSchedule['cadence'];
    },
    now = Date.now()
  ) {
    const { owner, requestId, note, cadence } = input;
    const current = new NeoRepository(this.db).readConversationId();
    if (!current || owner !== 'neo:' + current)
      return { ok: false as const, reason: 'owner_changed' };
    const schedules = new SessionScheduleRepository(this.db, this.changes);
    const sourceKind = input.task ? 'scheduled_task' : 'direct_reminder';
    const sourceId = JSON.stringify([owner, requestId]);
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
    const next = nextScheduleRun(cadence, now, sourceKind);
    if (next === null || next <= now || Number.isNaN(new Date(next).getTime()))
      return { ok: false as const, reason: 'invalid_cadence: choose an upcoming time.' };
    const plan = {
      sourceKind,
      sourceId,
      note,
      cadence,
      nudgeEvery: 1,
      target: { adapter: 'hyperneo', id: owner },
      createdBySession: owner,
    };
    const saved = this.enqueue(schedules, plan, next, now);
    if (input.task) openScheduledMatter(this.db, this.changes, saved.schedule, owner, note);
    return { ok: true as const, ...saved };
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

export function openScheduledMatter(
  db: Database,
  changes: Pick<ReactiveDatabase, 'notifyChange'> | undefined,
  schedule: SessionSchedule,
  owner: string,
  note: string
) {
  const store = new NeoMatterRepository(db, () => changes?.notifyChange('neo_matters'));
  const id = scheduledMatterId(schedule.id);
  return (
    store.getMatter(id) ??
    store.openMatter({
      id,
      sessionId: owner,
      projectId: null,
      originMessageId: null,
      title: reminderTitle(note),
      request: note,
      createdAt: schedule.createdAt,
    })
  );
}

export const sessionScheduleCreateWrites = defineRepositoryOp(
  'session.schedule.create.write',
  'write',
  SessionScheduleCreator,
  ['create', 'createWithStatus', 'direct'] as const
);
