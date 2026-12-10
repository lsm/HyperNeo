import { MIN_EVERY_MS, nextScheduleRun } from '../../lib/scheduler/session-schedule-cadence.ts';
import { SESSION_SCHEDULE_FIRE } from '../../lib/job-queue-constants.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { ReactiveDatabase } from '../reactive-database.ts';
import type { Database } from '../sqlite-compat.ts';
import { JobQueueRepository } from './job-queue-repository.ts';
import { type SessionSchedule, SessionScheduleRepository } from './session-schedule-repository.ts';

const MAX_BACKOFF_MS = 28_800_000;

function nextRunAfter(
  schedule: SessionSchedule,
  outcome: string,
  unconfirmedReceipt: boolean,
  now: number
): number | null {
  const once = schedule.cadence.kind === 'once';
  const settled =
    outcome === 'fired' || (outcome === 'skipped_delivery_unconfirmed' && !unconfirmedReceipt);
  if (outcome === 'source_gone' || outcome === 'target_gone' || (once && settled)) return null;
  const next = once ? now + MIN_EVERY_MS : nextScheduleRun(schedule.cadence, now);
  if (next === null || outcome !== 'skipped_unchanged') return next;
  const wait = next - now;
  const backedOff = wait * 2 ** Math.min(Math.max(0, schedule.dueCount - 2), 30);
  return now + Math.max(wait, Math.min(backedOff, MAX_BACKOFF_MS));
}

export class SessionScheduleRunWriter {
  private readonly schedules: SessionScheduleRepository;
  private readonly jobs: JobQueueRepository;

  constructor(db: Database, changes?: Pick<ReactiveDatabase, 'notifyChange'>) {
    this.schedules = new SessionScheduleRepository(db, changes);
    this.jobs = new JobQueueRepository(db);
  }

  start(id: string, jobId: string, dueAt: number, now: number): SessionSchedule | null {
    return this.schedules.countDue(id, jobId, dueAt, now);
  }

  finish(
    schedule: SessionSchedule,
    outcome: string,
    digest: string | null,
    messageId: string | null,
    now: number
  ): boolean {
    const { id, pendingJobId } = schedule;
    const newMessage = messageId !== schedule.lastMessageId ? messageId : null;
    if (outcome !== 'progress') this.schedules.recordRun(schedule, outcome, newMessage, now);
    if (!this.schedules.recordOutcome(schedule, outcome, digest, messageId)) return false;
    const receipt = !!messageId && !!this.schedules.deliveryReceipt(id, messageId);
    const runAt = nextRunAfter(schedule, outcome, receipt, now);
    if (runAt === null) return this.schedules.setStatus(id, 'active', 'done', pendingJobId, null);
    const job = this.jobs.enqueue({
      queue: SESSION_SCHEDULE_FIRE,
      payload: { scheduleId: id },
      runAt,
    });
    if (this.schedules.setPending(id, pendingJobId, job.id, runAt)) return true;
    this.jobs.deleteJob(job.id);
    return false;
  }

  progress(id: string, jobId: string, now: number): boolean {
    const current = this.schedules.get(id);
    if (
      current?.status !== 'active' ||
      !current.dueCount ||
      current.pendingJobId !== jobId ||
      this.jobs.getJob(jobId)?.status !== 'pending'
    )
      return false;
    if (!this.finish(current, 'progress', current.factsDigest, current.lastMessageId, now))
      return false;
    this.jobs.deleteJob(jobId);
    return true;
  }
}

export const sessionScheduleRunWrites = defineRepositoryOp(
  'session.schedule.run.write',
  'write',
  SessionScheduleRunWriter,
  ['start', 'finish', 'progress'] as const
);
