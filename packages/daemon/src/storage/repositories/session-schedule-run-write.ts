import { SessionRepository } from './session-repository.ts';
import superpipe, { type PipelineAPI } from 'superpipe';
import { neoDerivedId } from '../../lib/neo/derived-id.ts';
import { NeoPublicationRepository } from './neo-publication-repository.ts';
import { NeoRepository } from './neo-repository.ts';
import {
  isOwnerPlan,
  afterSettledPeriod,
  latestIntervalAt,
  MIN_EVERY_MS,
  nextScheduleRun,
  requireNextRun,
  scheduleRunPeriod,
} from '../../lib/scheduler/session-schedule-cadence.ts';
import { SESSION_SCHEDULE_FIRE } from '../../lib/job-queue-constants.ts';
import { defineRepositoryOp } from '../db-gateway/db-op.ts';
import type { ReactiveDatabase } from '../reactive-database.ts';
import type { Database } from '../sqlite-compat.ts';
import { markActivity, reminderOwner } from './activity-marks-worker.ts';
import { SDKMessageRepository } from './sdk-message-repository.ts';
import { type Job, JobQueueRepository } from './job-queue-repository.ts';
import { sessionScheduleProgressReads } from './session-schedule-progress-worker.ts';
import { type SessionSchedule, SessionScheduleRepository } from './session-schedule-repository.ts';
import { type ScheduledTodoClaim, scheduledMatterId } from '../../lib/scheduler/scheduled-task.ts';
import { NeoMatterRepository } from './neo-matter-repository.ts';
import { openScheduledMatter } from './session-schedule-create-write.ts';

const MAX_BACKOFF_MS = 28_800_000;

type DueJob = Pick<Job, 'id' | 'runAt' | 'claimToken'>;

function nextRunAfter(
  schedule: SessionSchedule,
  outcome: string,
  unconfirmedReceipt: boolean,
  now: number
): number | null {
  const once = schedule.cadence.kind === 'once';
  const settled =
    outcome === 'fired' ||
    outcome === 'failed' ||
    (outcome === 'skipped_delivery_unconfirmed' && !unconfirmedReceipt);
  if (outcome === 'source_gone' || outcome === 'target_gone' || (once && settled)) return null;
  const { cadence, sourceKind } = schedule;
  const anchor =
    (sourceKind === 'reminder' || isOwnerPlan(sourceKind)) && outcome !== 'progress'
      ? (latestIntervalAt(schedule, now) ?? now)
      : now;
  const from =
    isOwnerPlan(sourceKind) && schedule.nextRunAt !== null
      ? Math.max(anchor, schedule.nextRunAt)
      : anchor;
  const next = once ? now + MIN_EVERY_MS : nextScheduleRun(cadence, from, schedule.sourceKind);
  if (next === null || outcome !== 'skipped_unchanged') return next;
  const wait = next - anchor;
  const backedOff = wait * 2 ** Math.min(Math.max(0, schedule.dueCount - 2), 30);
  return anchor + Math.max(wait, Math.min(backedOff, MAX_BACKOFF_MS));
}

type TaskReport = {
  schedule: SessionSchedule;
  sessionId: string;
  reply: string | null;
};
type Finish = {
  schedule: SessionSchedule;
  outcome: string;
  digest: string | null;
  messageId: string | null;
  now: number;
};

const startRun = (superpipe({})('sessionSchedule.startRun') as PipelineAPI)
  .input(['schedules', 'id', 'job', 'now'])
  .pipe(
    (schedules: SessionScheduleRepository, id: string, job: DueJob) =>
      schedules.get(id)?.nextRunAt ?? job.runAt,
    ['schedules', 'id', 'job'],
    'dueAt'
  )
  .pipe(
    (schedules: SessionScheduleRepository, id: string, job: DueJob, dueAt: number, now: number) =>
      schedules.countDue(id, job.id, dueAt, now),
    ['schedules', 'id', 'job', 'dueAt', 'now'],
    'run'
  )
  .end('run') as (
  schedules: SessionScheduleRepository,
  id: string,
  job: DueJob,
  now: number
) => SessionSchedule | null;

const finishRun = (superpipe({})('sessionSchedule.finishRun') as PipelineAPI)
  .input(['schedules', 'jobs', 'run'])
  .pipe(
    (schedules: SessionScheduleRepository, { schedule, outcome, messageId, now }: Finish) => {
      const newMessage = messageId !== schedule.lastMessageId ? messageId : null;
      if (outcome !== 'progress') schedules.recordRun(schedule, outcome, newMessage, now);
    },
    ['schedules', 'run']
  )
  .pipe(
    (schedules: SessionScheduleRepository, run: Finish) =>
      schedules.recordOutcome(run.schedule, run.outcome, run.digest, run.messageId)
        ? { value: true }
        : { reason: false },
    ['schedules', 'run'],
    'result:done'
  )
  .pipe(
    (schedules: SessionScheduleRepository, { schedule, outcome, messageId, now }: Finish) => {
      const receipt = !!messageId && !!schedules.deliveryReceipt(schedule.id, messageId);
      return { runAt: nextRunAfter(schedule, outcome, receipt, now) };
    },
    ['schedules', 'run'],
    'following'
  )
  .pipe(
    (
      schedules: SessionScheduleRepository,
      jobs: JobQueueRepository,
      { schedule: { id, pendingJobId } }: Finish,
      { runAt }: { runAt: number | null }
    ) => {
      if (runAt === null) return schedules.setStatus(id, 'active', 'done', pendingJobId, null);
      const payload = { scheduleId: id };
      const job = jobs.enqueue({ queue: SESSION_SCHEDULE_FIRE, payload, runAt });
      if (schedules.setPending(id, pendingJobId, job.id, runAt)) return true;
      jobs.deleteJob(job.id);
      return false;
    },
    ['schedules', 'jobs', 'run', 'following'],
    'done'
  )
  .end('done') as (
  schedules: SessionScheduleRepository,
  jobs: JobQueueRepository,
  run: Finish
) => boolean;

export class SessionScheduleRunWriter {
  private readonly schedules: SessionScheduleRepository;
  private readonly jobs: JobQueueRepository;

  constructor(
    private readonly db: Database,
    private readonly changes?: Pick<ReactiveDatabase, 'notifyChange'>
  ) {
    this.schedules = new SessionScheduleRepository(db, changes);
    this.jobs = new JobQueueRepository(db);
  }

  start(id: string, job: DueJob, now: number): SessionSchedule | null {
    if (!this.schedules.dispatchCurrent(this.jobs, id, job.id, job.claimToken)) return null;
    return startRun(this.schedules, id, job, now);
  }

  checkTask(
    { scheduleId, jobId, claimToken }: ScheduledTodoClaim,
    now: number
  ):
    | { outcome: 'superseded' | 'target_gone' }
    | {
        schedule: SessionSchedule;
        owner: string;
        note: string;
        dueAt: number;
      } {
    const schedule = this.schedules.get(scheduleId);
    if (
      !claimToken ||
      schedule?.sourceKind !== 'scheduled_task' ||
      !schedule.note ||
      schedule.nextRunAt === null ||
      schedule.nextRunAt > now ||
      !this.schedules.dispatchCurrent(this.jobs, scheduleId, jobId, claimToken)
    )
      return { outcome: 'superseded' } as const;
    const owner = new sessionScheduleProgressReads.Repository(this.db).directOwner();
    const matter = new NeoMatterRepository(this.db).getMatter(scheduledMatterId(scheduleId));
    if (!owner || reminderOwner(schedule) !== owner || (matter && matter.sessionId !== owner))
      return { outcome: 'target_gone' } as const;
    return { schedule, owner, note: schedule.note, dueAt: schedule.nextRunAt };
  }

  readonly prepareTask = (superpipe({})('sessionSchedule.prepareTask') as PipelineAPI)
    .input(['claim', 'now'])
    .pipe(
      (claim: ScheduledTodoClaim, now: number) => {
        const ready = this.checkTask(claim, now);
        return 'outcome' in ready ? { reason: ready } : { value: ready };
      },
      ['claim', 'now'],
      'result:outcome'
    )
    .pipe(
      ({ schedule, owner, note }: { schedule: SessionSchedule; owner: string; note: string }) => {
        const matter = openScheduledMatter(this.db, this.changes, schedule, owner, note);
        const folder = new SessionRepository(this.db).getSession(owner)?.workspacePath?.trim();
        return { owner, note, folder, reopen: matter.status === 'open' ? null : matter.id };
      },
      'outcome',
      'matter'
    )
    .pipe(
      (
        {
          reopen,
          ...ready
        }: { owner: string; note: string; folder?: string; reopen: string | null },
        now: number
      ) => {
        if (reopen) {
          this.db
            .prepare(
              "UPDATE neo_matters SET status='open', outcome=NULL, settled_at=NULL, updated_at=? WHERE id=?"
            )
            .run(now, reopen);
          this.changes?.notifyChange('neo_matters');
        }
        return ready;
      },
      ['matter', 'now'],
      'outcome'
    )
    .end('outcome') as (
    claim: ScheduledTodoClaim,
    now: number
  ) => { outcome: 'superseded' | 'target_gone' } | { owner: string; note: string; folder?: string };

  unsettledLegacyTasks() {
    const rows = this.db
      .prepare(
        "SELECT message_id FROM session_schedule_runs WHERE source_kind='scheduled_task' AND outcome='fired' AND message_id LIKE 'scheduled:%'"
      )
      .all() as { message_id: string }[];
    return rows.map((row) => row.message_id);
  }

  readonly reportLegacyTask = (superpipe({})('sessionSchedule.reportLegacyTask') as PipelineAPI)
    .input(['sessionId', 'failed'])
    .pipe(
      (sessionId: string) => {
        if (!sessionId.startsWith('scheduled:')) return null;
        const scheduleId = sessionId.split(':')[1];
        const pending = this.db
          .prepare(
            "SELECT 1 FROM session_schedule_runs WHERE schedule_id=? AND message_id=? AND outcome='fired' AND source_kind='scheduled_task'"
          )
          .get(scheduleId, sessionId);
        return pending ? this.schedules.get(scheduleId) : null;
      },
      'sessionId',
      'schedule'
    )
    .pipe(
      (sessionId: string, failed: boolean, schedule: SessionSchedule | null) => {
        if (schedule?.sourceKind !== 'scheduled_task') return { reason: null };
        const messages = new SDKMessageRepository(this.db);
        const terminal = this.db
          .prepare(
            `SELECT sdk_uuid FROM sdk_messages WHERE session_id=? AND message_type='result'
        AND parent_tool_use_id IS NULL AND is_terminal=1 AND COALESCE(internal_compaction_turn,0)=0
        AND COALESCE(recovery_intercepted,0)=0
        ORDER BY rowid LIMIT 1`
          )
          .get(sessionId) as { sdk_uuid: string } | null;
        const result = terminal && messages.getMessageByUuid(sessionId, terminal.sdk_uuid);
        failed =
          !result &&
          (failed ||
            !!messages.getMessageByStatusAndUuid(sessionId, 'failed', neoDerivedId(sessionId)));
        if (!failed && result?.type !== 'result') return { reason: null };
        const reply =
          !failed && result?.type === 'result' && result.subtype === 'success' && !result.is_error
            ? result.result.trim().slice(0, 1500)
            : null;
        return { value: { schedule, sessionId, reply } };
      },
      ['sessionId', 'failed', 'schedule'],
      'result:report'
    )
    .pipe(
      ({ schedule, sessionId, reply }: TaskReport) =>
        this.settleLegacyTask(schedule, sessionId, reply !== null)
          ? { value: { schedule, sessionId, reply } }
          : { reason: null },
      'report',
      'result:report'
    )
    .pipe((report: TaskReport) => this.publishLegacyTask(report), 'report', 'report')
    .end('report') as (sessionId: string, failed: boolean) => string | null | undefined;

  private settleLegacyTask(schedule: SessionSchedule, sessionId: string, ok: boolean) {
    const id = schedule.id;
    const outcome = ok ? 'completed' : 'failed';
    if (
      !this.db
        .prepare(
          "UPDATE session_schedule_runs SET outcome=? WHERE schedule_id=? AND message_id=? AND outcome='fired' AND source_kind='scheduled_task'"
        )
        .run(outcome, id, sessionId).changes
    )
      return false;
    this.db
      .prepare('UPDATE session_schedules SET last_outcome=? WHERE id=? AND last_message_id=?')
      .run(outcome, id, sessionId);
    markActivity(this.db, {
      kind: 'schedule',
      key: id,
      schedule,
      at: Date.now(),
    });
    this.changes?.notifyChange('activity_marks');
    return true;
  }

  private publishLegacyTask({ schedule, sessionId, reply }: TaskReport) {
    const ok = reply !== null;
    const [, , policy] = JSON.parse(schedule.sourceId);
    const conversationId = new NeoRepository(this.db).readConversationId();
    if (
      !conversationId ||
      reminderOwner(schedule) !== 'neo:' + conversationId ||
      !(policy === 'always' || (policy === 'errors' && !ok))
    )
      return;
    const text = ok ? reply || 'Scheduled task completed.' : 'Scheduled task failed.';
    const receipt = new NeoPublicationRepository(this.db).append({
      conversationId,
      publicationId: neoDerivedId(sessionId + ':report'),
      session: sessionId,
      verbatim: true,
      fullText: schedule.note?.split('\n')[0].slice(0, 100) + '\n' + text,
      links: [],
    });
    if (!receipt.accepted) throw new Error(receipt.reason);
    return conversationId;
  }

  notify(id: string, jobId: string, claimToken: string | null, now: number) {
    const schedule = this.schedules.get(id);
    if (
      !claimToken ||
      schedule?.sourceKind !== 'direct_reminder' ||
      schedule.nextRunAt === null ||
      schedule.nextRunAt > now ||
      !this.schedules.dispatchCurrent(this.jobs, id, jobId, claimToken)
    )
      return { outcome: 'superseded' as const };
    const conversationId = new NeoRepository(this.db).readConversationId();
    if (!conversationId || reminderOwner(schedule) !== 'neo:' + conversationId) {
      if (!this.skip(schedule, 'target_gone', jobId, claimToken, now))
        throw new Error('Direct reminder lost its claim');
      return { outcome: 'target_gone' as const };
    }
    return this.recordNotification(schedule, conversationId, now);
  }

  runNow(id: string, updatedAt: number, jobId: string, periodAt: number) {
    const schedule = this.schedules.get(id);
    const conversationId = new NeoRepository(this.db).readConversationId();
    const now = Date.now();
    const job = this.jobs.getJob(jobId);
    if (
      !conversationId ||
      !schedule ||
      schedule.sourceKind !== 'direct_reminder' ||
      reminderOwner(schedule) !== 'neo:' + conversationId ||
      schedule.updatedAt !== updatedAt ||
      schedule.status !== 'active' ||
      schedule.pendingJobId !== jobId ||
      schedule.nextRunAt !== periodAt ||
      periodAt <= now ||
      job?.status !== 'pending' ||
      job.queue !== SESSION_SCHEDULE_FIRE ||
      job.payload.scheduleId !== id ||
      job.runAt !== periodAt ||
      job.claimToken !== null
    )
      return null;
    const due = startRun(this.schedules, id, job, now);
    if (!due || !this.jobs.deleteJob(jobId))
      throw new Error('Reminder lost its pending occurrence');
    return this.recordNotification(due, conversationId, now);
  }

  private recordNotification(schedule: SessionSchedule, conversationId: string, now: number) {
    const { id } = schedule;
    const slot = scheduleRunPeriod(schedule, now) ?? schedule.nextRunAt;
    const messageId = neoDerivedId(JSON.stringify(['direct_reminder', conversationId, id, slot]));
    const receipt = new NeoPublicationRepository(this.db).append({
      conversationId,
      publicationId: messageId,
      verbatim: true,
      fullText: schedule.note,
      links: [],
    });
    if (!receipt.accepted) throw new Error('Direct reminder refused: ' + receipt.reason);
    if (!this.finish({ schedule, outcome: 'fired', digest: null, messageId, now }))
      throw new Error('Direct reminder failed to advance');
    return { outcome: 'fired' as const, conversationId, created: receipt.created };
  }

  skip(
    schedule: SessionSchedule,
    outcome: string,
    jobId: string,
    claimToken: string | null,
    now: number
  ): boolean {
    if (!this.schedules.dispatchCurrent(this.jobs, schedule.id, jobId, claimToken)) return false;
    return this.finish({
      schedule,
      outcome,
      digest: schedule.factsDigest,
      messageId: schedule.lastMessageId,
      now,
    });
  }

  finish(run: Finish): boolean {
    return finishRun(this.schedules, this.jobs, run);
  }

  pause(observed: SessionSchedule): SessionSchedule | null {
    return this.stop(observed, 'paused');
  }

  endReminder(observed: SessionSchedule): SessionSchedule | null {
    return this.stop(observed, 'done');
  }

  private stop(observed: SessionSchedule, next: 'paused' | 'done'): SessionSchedule | null {
    const { id, pendingJobId } = observed;
    const { schedule, owner, current } = new sessionScheduleProgressReads.Repository(
      this.db
    ).access(id);
    if (
      !schedule ||
      schedule.status !== observed.status ||
      (next === 'done' && (!owner || schedule.status === 'done')) ||
      (next === 'paused' && schedule.status !== 'active') ||
      schedule.updatedAt !== observed.updatedAt ||
      schedule.pendingJobId !== pendingJobId ||
      schedule.sourceKind !== observed.sourceKind ||
      owner !== reminderOwner(observed) ||
      (owner && owner !== current)
    )
      return null;
    const job = pendingJobId ? this.jobs.getJob(pendingJobId) : null;
    if (
      job &&
      (job.status === 'processing' ||
        job.queue !== SESSION_SCHEDULE_FIRE ||
        job.payload.scheduleId !== id)
    )
      return null;
    if (!this.schedules.setStatus(id, schedule.status, next, pendingJobId, null)) return null;
    if (job?.status === 'pending' && !this.jobs.deleteJob(job.id))
      throw new Error('Schedule lost its pending job');
    return this.schedules.get(id);
  }

  remove(id: string, pendingJobId: string | null): boolean {
    if (!this.schedules.delete(id, pendingJobId)) return false;
    if (pendingJobId) this.jobs.deleteJob(pendingJobId);
    return true;
  }

  resume(observed: SessionSchedule, confirmedAt: number | null) {
    const { id } = observed;
    const { schedule, owner, current, reminder } = new sessionScheduleProgressReads.Repository(
      this.db
    ).access(id);
    if (
      schedule?.status !== 'paused' ||
      observed.status !== 'paused' ||
      schedule.pendingJobId !== null ||
      schedule.updatedAt !== observed.updatedAt ||
      schedule.sourceKind !== observed.sourceKind ||
      owner !== reminderOwner(observed) ||
      (owner && owner !== current)
    )
      return null;
    const now = Date.now();
    const { cadence } = schedule;
    if (reminder && cadence.kind === 'once' && cadence.at <= now && confirmedAt !== cadence.at)
      return { overdueAt: cadence.at };
    const settled = isOwnerPlan(schedule.sourceKind)
      ? this.schedules.listRuns(id, 1, schedule.sourceKind === 'scheduled_task' ? null : 'fired')[0]
          ?.periodAt
      : undefined;
    const after = afterSettledPeriod(cadence, now, settled);
    const nextRunAt = requireNextRun(cadence, after, schedule.sourceKind);
    const job = this.jobs.enqueue({
      queue: SESSION_SCHEDULE_FIRE,
      payload: { scheduleId: id },
      runAt: nextRunAt,
    });
    if (!this.schedules.setStatus(id, 'paused', 'active', null, { jobId: job.id, nextRunAt }))
      throw new Error('Schedule lost its paused revision');
    return this.schedules.get(id);
  }

  progress(id: string, jobId: string, now: number): boolean {
    const schedule = this.schedules.get(id);
    if (
      schedule?.status !== 'active' ||
      !schedule.dueCount ||
      schedule.pendingJobId !== jobId ||
      this.jobs.getJob(jobId)?.status !== 'pending'
    )
      return false;
    const { factsDigest: digest, lastMessageId: messageId } = schedule;
    if (!this.finish({ schedule, outcome: 'progress', digest, messageId, now })) return false;
    this.jobs.deleteJob(jobId);
    return true;
  }
}

export const sessionScheduleRunWrites = defineRepositoryOp(
  'session.schedule.run.write',
  'write',
  SessionScheduleRunWriter,
  [
    'start',
    'skip',
    'finish',
    'progress',
    'remove',
    'prepareTask',
    'unsettledLegacyTasks',
    'reportLegacyTask',
    'notify',
    'runNow',
    'pause',
    'endReminder',
    'resume',
  ] as const
);
