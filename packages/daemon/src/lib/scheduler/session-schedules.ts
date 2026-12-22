import superpipe, { type PipelineAPI } from 'superpipe';
import { gatewayFor } from '../../storage/db-gateway/db-gateway.ts';
import { sessionScheduleCreateWrites } from '../../storage/repositories/session-schedule-create-write.ts';
import { sessionScheduleProgressReads } from '../../storage/repositories/session-schedule-progress-worker.ts';
import { sessionScheduleRunWrites } from '../../storage/repositories/session-schedule-run-write.ts';
import type { Job, JobQueueRepository } from '../../storage/repositories/job-queue-repository.ts';
import {
  type NewSessionSchedule,
  type SessionSchedule,
  type SessionScheduleCadence,
  SessionScheduleRepository,
} from '../../storage/repositories/session-schedule-repository.ts';
import type { ReactiveDatabase } from '../../storage/reactive-database.ts';
import type { Database as BunDatabase } from '../../storage/sqlite-compat.ts';
import { SESSION_SCHEDULE_FIRE } from '../job-queue-constants.ts';
import { isValidCronExpression } from './cron-utils.ts';
import {
  MIN_EVERY_MS,
  nextScheduleRun,
  ownerOnlySchedule,
  requireNextRun,
} from './session-schedule-cadence.ts';
import { decideWaitProbe } from '../neo/wait-probe.ts';
import type { ScheduleFireDeps } from './session-schedule-fire.ts';
import { workerInputReads } from '../../storage/repositories/worker-input-worker.ts';

export type ScheduleWakeUpdate = { previousNote: string | null; note: string; title: string };

export interface ScheduleSource {
  kind: string;
  alwaysFire?: boolean;
  deliver?: ScheduleFireDeps['deliver'];
  label?(id: string, note: string | null): string | null;
  dailyRunLimit?(id: string): number | null;
  facts(id: string): Promise<
    | {
        digest: string;
        summary: string;
        wakeUpdate?: ScheduleWakeUpdate;
        expiresAt?: number;
      }
    | 'not_due'
    | null
  >;
  message(
    id: string,
    change: { summary: string; nudge: boolean }
  ): string | null | Promise<string | null>;
}

type Gate<T> = { value: T } | { reason: string };

export function requireValidCadence(
  cadence: SessionScheduleCadence,
  now = Date.now()
): Gate<SessionScheduleCadence> {
  if (cadence.kind === 'every')
    return cadence.everyMs >= MIN_EVERY_MS
      ? { value: cadence }
      : { reason: 'invalid_cadence: every must be at least one minute.' };
  if (cadence.kind === 'once')
    return cadence.at > now
      ? { value: cadence }
      : { reason: 'invalid_cadence: a one-shot time must be in the future.' };
  return isValidCronExpression(cadence.cron) && nextScheduleRun(cadence, now) !== null
    ? { value: cadence }
    : { reason: `invalid_cadence: "${cadence.cron}" in ${cadence.timezone} has no next run.` };
}

export class SessionScheduler {
  readonly repo: SessionScheduleRepository;
  private readonly sources = new Map<string, ScheduleSource>();
  private readonly messageProgress = new Map<string, string | null>();

  constructor(
    readonly db: BunDatabase,
    private readonly jobQueue: JobQueueRepository,
    changes?: Pick<ReactiveDatabase, 'notifyChange'>
  ) {
    this.repo = new SessionScheduleRepository(db, changes);
    this.registerSource({
      kind: 'reminder',
      label: (_id, note) => note,
      facts: (id) =>
        gatewayFor(this.db).call(sessionScheduleProgressReads, 'facts', 'reminder', id),
      message: (_id, change) => change.summary,
    });
    this.registerSource({
      kind: 'self_wake',
      label: (_id, note) => note,
      dailyRunLimit: () => 1500,
      facts: (id) =>
        gatewayFor(this.db).call(sessionScheduleProgressReads, 'facts', 'self_wake', id),
      message: (_id, change) => change.summary,
    });
    this.registerSource({
      kind: 'wait_probe',
      dailyRunLimit: () => 1500,
      facts: async (id) => {
        const { todo, queued } = await gatewayFor(this.db).call(
          workerInputReads,
          'waitProbeFacts',
          id
        );
        return decideWaitProbe(todo, id, queued, Date.now());
      },
      message: (_id, change) => change.summary,
    });
  }

  registerSource(source: ScheduleSource): void {
    this.sources.set(source.kind, source);
  }

  source(kind: string): ScheduleSource | null {
    return this.sources.get(kind) ?? null;
  }

  async facts(schedule: SessionSchedule) {
    const source = this.source(schedule.sourceKind);
    if (!source) throw new Error(`Unregistered schedule source: ${schedule.sourceKind}`);
    const facts = await source.facts(schedule.sourceId);
    if (!facts || facts === 'not_due') return facts;
    const digest = await this.progressDigest(schedule, facts.digest);
    return digest ? { ...facts, digest } : facts;
  }

  private progressDigest(schedule: SessionSchedule, facts: string | null) {
    return gatewayFor(this.db).call(sessionScheduleProgressReads, 'digest', schedule, facts);
  }

  private readonly refreshSchedule = (superpipe({})('sessionSchedule.progress') as PipelineAPI)
    .input(['schedule'])
    .pipe(
      (row: SessionSchedule): { value: SessionSchedule } | { reason: false } =>
        row.status === 'active' && row.dueCount > 0 && row.pendingJobId
          ? { value: row }
          : { reason: false },
      'schedule',
      'result:progress'
    )
    .pipe(
      async (row: SessionSchedule) => ({ row, facts: await this.facts(row) }),
      'progress',
      'snapshot'
    )
    .pipe(
      ({
        row,
        facts,
      }: {
        row: SessionSchedule;
        facts: Awaited<ReturnType<SessionScheduler['facts']>>;
      }) => {
        if (!facts || facts === 'not_due' || facts.digest === row.factsDigest) return false;
        return gatewayFor(this.db).call(
          sessionScheduleRunWrites,
          'progress',
          row.id,
          row.pendingJobId!,
          Date.now()
        );
      },
      'snapshot',
      'progress'
    )
    .endAsync('progress') as (schedule: SessionSchedule) => Promise<boolean>;

  async refreshProgress(sessionId?: string): Promise<void> {
    const rows = await gatewayFor(this.db).call(
      sessionScheduleProgressReads,
      'candidates',
      sessionId
    );
    for (const row of rows) {
      const key = await this.progressDigest(row, null);
      if (sessionId && this.messageProgress.has(row.id) && this.messageProgress.get(row.id) === key)
        continue;
      this.messageProgress.set(row.id, key);
      await this.refreshSchedule(row);
    }
  }

  private enqueue(scheduleId: string, runAt: number): string {
    return this.jobQueue.enqueue({ queue: SESSION_SCHEDULE_FIRE, payload: { scheduleId }, runAt })
      .id;
  }

  createAsync(input: NewSessionSchedule, now = Date.now()): Promise<SessionSchedule> {
    return gatewayFor(this.db).call(sessionScheduleCreateWrites, 'create', input, now);
  }

  create(input: NewSessionSchedule, now = Date.now()): SessionSchedule {
    const existing = this.repo.getBySource(input.sourceKind, input.sourceId);
    if (existing) return existing;
    const nextRunAt = requireNextRun(input.cadence, now, input.sourceKind);
    return this.db.transaction(() => {
      const created = this.repo.create(input, nextRunAt, now);
      this.repo.setPending(created.id, null, this.enqueue(created.id, nextRunAt), nextRunAt);
      return this.repo.get(created.id) as SessionSchedule;
    })();
  }

  pause(schedule: SessionSchedule): SessionSchedule | null {
    if (schedule.pendingJobId) this.jobQueue.deleteJob(schedule.pendingJobId);
    return this.repo.setStatus(schedule.id, 'active', 'paused', schedule.pendingJobId, null)
      ? this.repo.get(schedule.id)
      : null;
  }

  resume(schedule: SessionSchedule, now = Date.now()): SessionSchedule | null {
    const nextRunAt = requireNextRun(schedule.cadence, now, schedule.sourceKind);
    const jobId = this.enqueue(schedule.id, nextRunAt);
    if (this.repo.setStatus(schedule.id, 'paused', 'active', null, { jobId, nextRunAt }))
      return this.repo.get(schedule.id);
    this.jobQueue.deleteJob(jobId);
    return null;
  }

  delete(schedule: SessionSchedule): boolean {
    if (schedule.pendingJobId) this.jobQueue.deleteJob(schedule.pendingJobId);
    return this.repo.delete(schedule.id, schedule.pendingJobId);
  }

  startRun({ id, runAt, payload, claimToken }: Job): Promise<SessionSchedule | null> {
    const { scheduleId } = payload as { scheduleId: string };
    const job = { id, runAt, claimToken };
    return gatewayFor(this.db).call(sessionScheduleRunWrites, 'start', scheduleId, job, Date.now());
  }

  finishRun(
    schedule: SessionSchedule,
    outcome: string,
    digest = schedule.factsDigest,
    messageId = schedule.lastMessageId,
    now = Date.now()
  ): Promise<boolean> {
    const run = { schedule, outcome, digest, messageId, now };
    return gatewayFor(this.db).call(sessionScheduleRunWrites, 'finish', run);
  }

  recover(now = Date.now()): number {
    let recovered = 0;
    for (const schedule of this.repo.listActiveWithoutJob()) {
      const dueAt = schedule.nextRunAt ?? now;
      const runAt = Math.max(dueAt, now);
      const nextRunAt =
        schedule.sourceKind === 'reminder' || ownerOnlySchedule(schedule.sourceKind)
          ? dueAt
          : runAt;
      const jobId = this.enqueue(schedule.id, runAt);
      if (this.repo.setPending(schedule.id, schedule.pendingJobId, jobId, nextRunAt)) recovered++;
      else this.jobQueue.deleteJob(jobId);
    }
    return recovered;
  }
}
