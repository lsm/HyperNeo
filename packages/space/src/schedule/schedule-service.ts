import type { Database as BunDatabase } from '../../../daemon/src/storage/sqlite-compat.ts';
import { gatewayFor } from '../../../daemon/src/storage/db-gateway/db-gateway.ts';
import { taskSchedulePauseWrites } from '../storage/task-schedule-pause-write.ts';
import { taskScheduleDeleteWrites } from '../storage/task-schedule-delete-write.ts';
import type {
  SpaceTaskPriority,
  TaskSchedule,
  TaskScheduleStatus,
  TaskScheduleTriggerType,
} from '@hyperneo/shared';
import type { TaskScheduleRepository } from '../storage/task-schedule-repository.ts';
import type { JobQueueRepository } from '../../../daemon/src/storage/repositories/job-queue-repository.ts';
import type { SpaceRepository } from '../storage/space-repository.ts';
import { getNextRunAt } from '../../../daemon/src/lib/scheduler/cron-utils.ts';
import {
  computeInitialNextRun,
  computeResumeNextRun,
  validateCreateTrigger,
  validateScheduleUpdate,
} from './schedule-trigger.ts';
import { TASK_SCHEDULE_FIRE } from '../../../daemon/src/lib/job-queue-constants.ts';

export interface CreateScheduleInput {
  spaceId: string;
  title: string;
  description?: string;
  priority?: SpaceTaskPriority;
  preferredWorkflowId?: string | null;
  labels?: string[];
  metadata?: Record<string, unknown>;
  triggerType: TaskScheduleTriggerType;
  cronExpression?: string | null;
  runAt?: number | null;
  timezone?: string;
  createdByAgent?: string | null;
  createdBySession?: string | null;
}

export interface CreateGoalScheduleInput extends CreateScheduleInput {
  goalId: string;
}

export interface UpdateScheduleInput {
  title?: string;
  description?: string;
  priority?: SpaceTaskPriority;
  preferredWorkflowId?: string | null;
  labels?: string[];
  cronExpression?: string | null;
  runAt?: number | null;
  timezone?: string;
}

export interface TaskScheduleFirePayload extends Record<string, unknown> {
  scheduleId: string;
}

export interface ScheduleServiceDeps {
  db: BunDatabase;
  scheduleRepo: TaskScheduleRepository;
  jobQueue: JobQueueRepository;
  spaceRepo: SpaceRepository;
}

export class ScheduleService {
  constructor(private readonly deps: ScheduleServiceDeps) {}

  createSchedule(input: CreateScheduleInput): TaskSchedule {
    return this.createScheduleInternal(input, null);
  }

  createGoalSchedule(input: CreateGoalScheduleInput): TaskSchedule {
    return this.createScheduleInternal(input, input.goalId);
  }

  private createScheduleInternal(input: CreateScheduleInput, goalId: string | null): TaskSchedule {
    validateCreateTrigger(input);

    const { spaceRepo, db, scheduleRepo, jobQueue } = this.deps;
    const space = spaceRepo.getSpace(input.spaceId);
    if (!space) throw new Error(`Space not found: ${input.spaceId}`);
    if (space.status !== 'active') {
      throw new Error(`Cannot create schedule in a non-active space (current: ${space.status})`);
    }

    const tz = input.timezone ?? 'UTC';
    const nextRunAt = computeInitialNextRun(input, tz);

    const scheduleId = db.transaction(() => {
      const schedule = scheduleRepo.create({
        spaceId: input.spaceId,
        title: input.title,
        description: input.description,
        priority: input.priority,
        preferredWorkflowId: input.preferredWorkflowId,
        labels: input.labels,
        metadata: input.metadata,
        triggerType: input.triggerType,
        cronExpression: input.cronExpression,
        runAt: input.runAt,
        timezone: tz,
        nextRunAt,
        createdByAgent: input.createdByAgent,
        createdBySession: input.createdBySession,
        goalId,
      });

      const job = jobQueue.enqueue({
        queue: TASK_SCHEDULE_FIRE,
        payload: { scheduleId: schedule.id } satisfies TaskScheduleFirePayload,
        runAt: nextRunAt,
      });

      scheduleRepo.updatePendingJobId(schedule.id, job.id);
      return schedule.id;
    })();

    return scheduleRepo.getById(scheduleId) as TaskSchedule;
  }

  updateSchedule(scheduleId: string, input: UpdateScheduleInput): TaskSchedule {
    const { db, scheduleRepo, jobQueue } = this.deps;

    const existing = scheduleRepo.getById(scheduleId);
    if (!existing) throw new Error(`Schedule not found: ${scheduleId}`);

    validateScheduleUpdate(existing, input);

    const timingChanged =
      input.cronExpression !== undefined ||
      input.runAt !== undefined ||
      input.timezone !== undefined;

    const merged = {
      triggerType: existing.triggerType,
      cronExpression:
        input.cronExpression !== undefined ? input.cronExpression : existing.cronExpression,
      runAt: input.runAt !== undefined ? input.runAt : existing.runAt,
      timezone: input.timezone ?? existing.timezone,
    };

    let plannedNextRunAt: number | null = null;
    if (timingChanged) {
      if (merged.triggerType === 'cron' && merged.cronExpression) {
        plannedNextRunAt = getNextRunAt(merged.cronExpression, merged.timezone);
        if (plannedNextRunAt === null) {
          throw new Error(
            `Could not compute next run from cronExpression "${merged.cronExpression}" with timezone "${merged.timezone}"`
          );
        }
      } else if (merged.triggerType === 'at' && merged.runAt) {
        plannedNextRunAt = merged.runAt;
      } else {
        throw new Error(
          'Cannot apply update: resulting trigger configuration has no next run time.'
        );
      }
    }

    db.transaction(() => {
      const updateParams: Parameters<typeof scheduleRepo.update>[1] = {};
      if (input.title !== undefined) updateParams.title = input.title;
      if (input.description !== undefined) updateParams.description = input.description;
      if (input.priority !== undefined) updateParams.priority = input.priority;
      if ('preferredWorkflowId' in input) {
        updateParams.preferredWorkflowId = input.preferredWorkflowId;
      }
      if (input.labels !== undefined) updateParams.labels = input.labels;
      if ('cronExpression' in input) updateParams.cronExpression = input.cronExpression;
      if ('runAt' in input) updateParams.runAt = input.runAt;
      if (input.timezone !== undefined) updateParams.timezone = input.timezone;
      scheduleRepo.update(scheduleId, updateParams);

      if (existing.status === 'active' && timingChanged) {
        if (existing.pendingJobId) jobQueue.deleteJob(existing.pendingJobId);

        let pendingJobId: string | null = null;
        if (plannedNextRunAt !== null) {
          const job = jobQueue.enqueue({
            queue: TASK_SCHEDULE_FIRE,
            payload: { scheduleId } satisfies TaskScheduleFirePayload,
            runAt: plannedNextRunAt,
          });
          pendingJobId = job.id;
        }

        scheduleRepo.update(scheduleId, { nextRunAt: plannedNextRunAt ?? undefined });
        scheduleRepo.updatePendingJobId(scheduleId, pendingJobId);
      }
    })();

    return scheduleRepo.getById(scheduleId) as TaskSchedule;
  }

  pauseScheduleAsync(scheduleId: string): Promise<TaskSchedule> {
    return gatewayFor(this.deps.db).call(taskSchedulePauseWrites, 'pause', scheduleId);
  }

  ensureSchedulePaused(scheduleId: string): Promise<TaskSchedule> {
    return gatewayFor(this.deps.db).call(taskSchedulePauseWrites, 'ensurePaused', scheduleId);
  }

  pauseSchedule(scheduleId: string): TaskSchedule {
    const { scheduleRepo, jobQueue } = this.deps;
    const schedule = scheduleRepo.getById(scheduleId);
    if (!schedule) throw new Error(`Schedule not found: ${scheduleId}`);
    if (schedule.status !== 'active') {
      throw new Error(`Schedule is not active (current: ${schedule.status})`);
    }

    const observedPendingJobId = schedule.pendingJobId;
    if (observedPendingJobId) jobQueue.deleteJob(observedPendingJobId);

    const ok = scheduleRepo.pauseIfPending(scheduleId, 'active', observedPendingJobId);
    if (!ok) {
      const fresh = scheduleRepo.getById(scheduleId);
      if (!fresh) throw new Error(`Schedule not found: ${scheduleId}`);
      return fresh;
    }
    return scheduleRepo.getById(scheduleId) as TaskSchedule;
  }

  resumeSchedule(scheduleId: string): TaskSchedule {
    const { scheduleRepo, jobQueue } = this.deps;
    const schedule = scheduleRepo.getById(scheduleId);
    if (!schedule) throw new Error(`Schedule not found: ${scheduleId}`);
    if (schedule.status !== 'paused') {
      throw new Error(`Schedule is not paused (current: ${schedule.status})`);
    }

    const nextRunAt = computeResumeNextRun(schedule);

    if (nextRunAt === null && schedule.triggerType === 'at') {
      const ok = scheduleRepo.resumeIfPaused(scheduleId, {
        nextRunAt: null,
        pendingJobId: null,
        status: 'completed',
      });
      if (!ok) {
        const fresh = scheduleRepo.getById(scheduleId);
        if (!fresh) throw new Error(`Schedule not found: ${scheduleId}`);
        return fresh;
      }
      return scheduleRepo.getById(scheduleId) as TaskSchedule;
    }

    const job = jobQueue.enqueue({
      queue: TASK_SCHEDULE_FIRE,
      payload: { scheduleId } satisfies TaskScheduleFirePayload,
      runAt: nextRunAt as number,
    });

    const ok = scheduleRepo.resumeIfPaused(scheduleId, {
      nextRunAt,
      pendingJobId: job.id,
      status: 'active',
    });
    if (!ok) {
      jobQueue.deleteJob(job.id);
      const fresh = scheduleRepo.getById(scheduleId);
      if (!fresh) throw new Error(`Schedule not found: ${scheduleId}`);
      return fresh;
    }
    return scheduleRepo.getById(scheduleId) as TaskSchedule;
  }

  deleteScheduleAsync(scheduleId: string): Promise<boolean> {
    return gatewayFor(this.deps.db).call(taskScheduleDeleteWrites, 'delete', scheduleId);
  }

  deleteSchedule(scheduleId: string): boolean {
    const { scheduleRepo, jobQueue } = this.deps;
    const schedule = scheduleRepo.getById(scheduleId);
    if (!schedule) return false;
    const observedPendingJobId = schedule.pendingJobId;
    if (observedPendingJobId) jobQueue.deleteJob(observedPendingJobId);
    const ok = scheduleRepo.deleteIfPending(scheduleId, observedPendingJobId);
    if (!ok) {
      return false;
    }
    return true;
  }

  getSchedule(scheduleId: string): TaskSchedule | null {
    return this.deps.scheduleRepo.getById(scheduleId);
  }

  listSchedules(spaceId: string, status?: TaskScheduleStatus): TaskSchedule[] {
    return this.deps.scheduleRepo.listBySpace(spaceId, status);
  }

  recoverSchedulesForSpace(spaceId: string): number {
    const { db, scheduleRepo, jobQueue } = this.deps;

    const schedules = scheduleRepo.listActiveBySpace(spaceId);
    let recovered = 0;

    for (const candidate of schedules) {
      if (candidate.pendingJobId) continue;

      db.transaction(() => {
        const schedule = scheduleRepo.getById(candidate.id);
        if (!schedule) return;
        if (schedule.status !== 'active') return;
        if (schedule.pendingJobId) return;

        if (schedule.triggerType === 'cron' && schedule.cronExpression) {
          const next = getNextRunAt(schedule.cronExpression, schedule.timezone);
          if (next === null) {
            return;
          }
          const job = jobQueue.enqueue({
            queue: TASK_SCHEDULE_FIRE,
            payload: { scheduleId: schedule.id } satisfies TaskScheduleFirePayload,
            runAt: next,
          });
          scheduleRepo.update(schedule.id, { nextRunAt: next });
          scheduleRepo.updatePendingJobId(schedule.id, job.id);
          recovered++;
          return;
        }

        if (schedule.triggerType === 'at' && schedule.runAt) {
          if (schedule.runAt < Date.now()) {
            scheduleRepo.updateStatus(schedule.id, 'completed');
            return;
          }
          const job = jobQueue.enqueue({
            queue: TASK_SCHEDULE_FIRE,
            payload: { scheduleId: schedule.id } satisfies TaskScheduleFirePayload,
            runAt: schedule.runAt,
          });
          scheduleRepo.updatePendingJobId(schedule.id, job.id);
          recovered++;
        }
      })();
    }

    return recovered;
  }
}
