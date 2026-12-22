import { generateUUID } from '@hyperneo/shared';
import type {
  SessionSchedule,
  SessionScheduleStatus,
} from '@hyperneo/shared/types/session-schedule';
import {
  missedReminderSlots,
  scheduleRunPeriod,
} from '../../lib/scheduler/session-schedule-cadence.ts';
import type { WorkRef } from '../../lib/drivers/types.ts';
import type { ReactiveDatabase } from '../reactive-database.ts';
import type { Database as BunDatabase } from '../sqlite-compat.ts';
import type { JobQueueRepository } from './job-queue-repository.ts';
import { markActivity, reminderOwner } from './activity-marks-worker.ts';

export type {
  SessionSchedule,
  SessionScheduleCadence,
  SessionScheduleStatus,
} from '@hyperneo/shared/types/session-schedule';

export type NewSessionSchedule = Pick<
  SessionSchedule,
  'target' | 'sourceKind' | 'sourceId' | 'note' | 'cadence' | 'nudgeEvery' | 'createdBySession'
>;

export type ScheduleWakeMetadata = {
  scheduleId: string;
  sourceKind: string;
  sourceId: string;
  title?: string | null;
};

export type ScheduleWakeNoteUpdate = {
  pendingJobId: string | null;
  previousNote: string | null;
  note: string;
};

export type ScheduledWakeAdmission = {
  metadata: ScheduleWakeMetadata;
  pendingJobId: string | null;
  firedAt: number;
  update?: ScheduleWakeNoteUpdate;
};

type Row = Record<string, unknown>;

function toSchedule(row: Row): SessionSchedule {
  const text = (key: string) => (row[key] as string | null) ?? null;
  const num = (key: string) => (row[key] as number | null) ?? null;
  return {
    id: row.id as string,
    target: JSON.parse(row.target as string) as WorkRef,
    sourceKind: row.source_kind as string,
    sourceId: row.source_id as string,
    note: text('note'),
    cadence:
      row.cadence_kind === 'cron'
        ? { kind: 'cron', cron: row.cron as string, timezone: row.timezone as string }
        : row.cadence_kind === 'once'
          ? { kind: 'once', at: row.once_at as number }
          : { kind: 'every', everyMs: row.every_ms as number },
    nudgeEvery: row.nudge_every as number,
    status: row.status as SessionScheduleStatus,
    nextRunAt: num('next_run_at'),
    pendingJobId: text('pending_job_id'),
    dueCount: row.due_count as number,
    factsDigest: text('facts_digest'),
    lastRunAt: num('last_run_at'),
    lastOutcome: text('last_outcome'),
    lastSkipReason: text('last_skip_reason'),
    lastMessageId: text('last_message_id'),
    createdBySession: text('created_by_session'),
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
  };
}

const skipReason = (outcome: string) => (outcome.startsWith('skipped_') ? outcome.slice(8) : null);

export interface SessionScheduleRun {
  periodAt?: number;
  missed?: { count: number; atLeast: boolean };
  dueAt: number | null;
  firedAt: number;
  outcome: string;
  skipReason: string | null;
  messageId: string | null;
}

export class SessionScheduleRepository {
  constructor(
    private readonly db: BunDatabase,
    private readonly changes?: Pick<ReactiveDatabase, 'notifyChange'>
  ) {}

  private marked(id: string, write: () => boolean, schedule?: NewSessionSchedule): boolean {
    const changed = this.db.transaction(() => {
      const before = schedule ?? this.get(id);
      const done = write();
      if (done && before)
        markActivity(this.db, { kind: 'schedule', key: id, schedule: before, at: Date.now() });
      return done;
    }, 'immediate')();
    if (changed) this.changes?.notifyChange('activity_marks');
    return changed;
  }

  dispatchCurrent(jobs: JobQueueRepository, id: string, jobId: string, claimToken: string | null) {
    const schedule = this.get(id);
    if (schedule?.status !== 'active' || schedule.pendingJobId !== jobId) return false;
    return claimToken === null
      ? jobs.getJob(jobId)?.status === 'pending'
      : jobs.isClaimCurrent(jobId, claimToken);
  }

  recordRun(
    schedule: SessionSchedule,
    outcome: string,
    messageId: string | null,
    firedAt: number
  ): void {
    const period = scheduleRunPeriod(schedule, firedAt);
    const missed = missedReminderSlots(schedule, period);
    this.db
      .prepare(`INSERT OR IGNORE INTO session_schedule_runs
      (schedule_id, source_kind, source_id, period_at, missed_slots, missed_lower_bound, due_at, fired_at, outcome, message_id)
      SELECT id, source_kind, source_id, ?, ?, ?, ?, ?, ?, ? FROM session_schedules WHERE id = ?`)
      .run(
        period,
        missed?.count ?? null,
        missed ? Number(missed.atLeast) : null,
        schedule.nextRunAt,
        firedAt,
        outcome,
        messageId,
        schedule.id
      );
  }

  budgetRuns(sourceKind: string, sourceId: string, since: number) {
    return this.db
      .prepare(`SELECT COUNT(*) FILTER (WHERE outcome = 'fired') AS fired,
      COUNT(*) FILTER (WHERE outcome = 'skipped_budget' AND message_id IS NOT NULL) AS noticed
      FROM session_schedule_runs WHERE source_kind = ? AND source_id = ? AND fired_at > ?`)
      .get(sourceKind, sourceId, since) as { fired: number; noticed: number };
  }

  listRuns(scheduleId: string, limit: number, outcome: string | null = null): SessionScheduleRun[] {
    return (
      this.db
        .prepare(`SELECT period_at, missed_slots, missed_lower_bound, due_at, fired_at, outcome, message_id FROM session_schedule_runs
        WHERE schedule_id = ?1 AND (?2 IS NULL OR outcome = ?2) ORDER BY id DESC LIMIT ?3`)
        .all(scheduleId, outcome, limit) as {
        period_at: number | null;
        missed_slots: number | null;
        missed_lower_bound: number | null;
        due_at: number | null;
        fired_at: number;
        outcome: string;
        message_id: string | null;
      }[]
    ).map((row) => ({
      ...(row.period_at === null ? {} : { periodAt: row.period_at }),
      ...(row.missed_slots === null
        ? {}
        : { missed: { count: row.missed_slots, atLeast: row.missed_lower_bound === 1 } }),
      dueAt: row.due_at,
      firedAt: row.fired_at,
      outcome: row.outcome,
      skipReason: skipReason(row.outcome),
      messageId: row.message_id,
    }));
  }

  editable(owner: string, edit: { scheduleId: string; updatedAt: number; pendingJobId: string }) {
    const row = this.get(edit.scheduleId);
    if (
      !row ||
      row.sourceKind !== 'direct_reminder' ||
      row.status !== 'active' ||
      reminderOwner(row) !== owner ||
      row.updatedAt !== edit.updatedAt ||
      row.pendingJobId !== edit.pendingJobId ||
      row.nextRunAt === null
    )
      return null;
    const last = this.listRuns(row.id, 1, 'fired')[0];
    return { cadence: row.cadence, next: row.nextRunAt, settled: last?.periodAt ?? last?.dueAt };
  }

  private writeNote(id: string, sql: string, note: string, ...values: (string | number | null)[]) {
    return this.marked(id, () => this.db.run(sql, note, ...values).changes > 0);
  }

  reviseDirect(
    id: string,
    note: string,
    cadence: SessionSchedule['cadence'],
    next: number,
    now: number
  ) {
    return this.writeNote(
      id,
      `UPDATE session_schedules SET note = ?, cadence_kind = ?, every_ms = ?, cron = ?,
       timezone = ?, once_at = ?, next_run_at = ?, updated_at = MAX(updated_at + 1, ?)
       WHERE id = ? AND source_kind = 'direct_reminder' AND status = 'active'`,
      note,
      cadence.kind,
      cadence.kind === 'every' ? cadence.everyMs : null,
      cadence.kind === 'cron' ? cadence.cron : null,
      cadence.kind === 'cron' ? cadence.timezone : 'UTC',
      cadence.kind === 'once' ? cadence.at : null,
      next,
      now,
      id
    );
  }

  replaceNote(id: string, previous: string | null, note: string): boolean {
    return this.writeNote(
      id,
      'UPDATE session_schedules SET note = ?, updated_at = ? WHERE id = ? AND note IS ?',
      note,
      Date.now(),
      id,
      previous
    );
  }

  applyWakeNoteUpdate(scheduleId: string, update?: ScheduleWakeNoteUpdate): boolean {
    if (!update) return true;
    const schedule = this.get(scheduleId);
    if (schedule?.status !== 'active' || schedule.pendingJobId !== update.pendingJobId)
      return false;
    if (!this.replaceNote(scheduleId, update.previousNote, update.note))
      throw new Error('Schedule note changed before the wake was enqueued');
    return true;
  }

  recordWake(
    sessionId: string,
    messageId: string,
    metadata: ScheduleWakeMetadata,
    firedAt: number
  ): boolean {
    return (
      this.db.run(
        `INSERT OR IGNORE INTO session_schedule_wakes
        (session_id, message_id, metadata_json, fired_at) VALUES (?, ?, ?, ?)`,
        sessionId,
        messageId,
        JSON.stringify(metadata),
        firedAt
      ).changes > 0
    );
  }

  create(input: NewSessionSchedule, nextRunAt: number, now = Date.now()): SessionSchedule {
    const id = generateUUID();
    const { cadence } = input;
    this.marked(
      id,
      () =>
        this.db
          .prepare(
            `INSERT INTO session_schedules (id, target, source_kind, source_id, note, cadence_kind,
           every_ms, cron, timezone, once_at, nudge_every, next_run_at, created_by_session,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            JSON.stringify(input.target),
            input.sourceKind,
            input.sourceId,
            input.note,
            cadence.kind,
            cadence.kind === 'every' ? cadence.everyMs : null,
            cadence.kind === 'cron' ? cadence.cron : null,
            cadence.kind === 'cron' ? cadence.timezone : 'UTC',
            cadence.kind === 'once' ? cadence.at : null,
            input.nudgeEvery,
            nextRunAt,
            input.createdBySession,
            now,
            now
          ).changes > 0,
      input
    );
    return this.get(id) as SessionSchedule;
  }

  get(id: string): SessionSchedule | null {
    const row = this.db
      .prepare('SELECT * FROM session_schedules WHERE id = ?')
      .get(id) as Row | null;
    return row ? toSchedule(row) : null;
  }

  getBySource(kind: string, sourceId: string): SessionSchedule | null {
    const row = this.db
      .prepare('SELECT * FROM session_schedules WHERE source_kind = ? AND source_id = ?')
      .get(kind, sourceId) as Row | null;
    return row ? toSchedule(row) : null;
  }

  list(target?: WorkRef, mode?: 'progress' | 'self_wake' | { owner: string }): SessionSchedule[] {
    const filters: string[] = [];
    const params: string[] = [];
    if (typeof mode === 'object') {
      if (!/^neo:[^:\s]+$/.test(mode.owner)) return [];
      filters.push(`source_kind IN ('reminder', 'direct_reminder', 'goal_journal_check') AND (
        created_by_session = ? OR (
          created_by_session IS NULL
          AND json_type(target, '$.daemon') IS NULL
          AND json_extract(target, '$.adapter') = 'hyperneo'
          AND json_extract(target, '$.id') = ?
        )
      )`);
      params.push(mode.owner, mode.owner);
    }
    if (mode === 'self_wake') filters.push("source_kind = 'self_wake'");
    if (mode === 'progress')
      filters.push("status = 'active' AND due_count > 0 AND pending_job_id IS NOT NULL");
    if (target) {
      params.push(target.adapter, target.id);
      filters.push("json_extract(target, '$.adapter') = ? AND json_extract(target, '$.id') = ?");
    }
    const where = filters.length ? ` WHERE ${filters.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM session_schedules${where} ORDER BY created_at`)
      .all(...params) as Row[];
    const schedules = rows.map(toSchedule);
    return typeof mode === 'object'
      ? schedules.filter((row) => reminderOwner(row) === mode.owner)
      : schedules;
  }

  listActiveWithoutJob(): SessionSchedule[] {
    return (
      this.db
        .prepare(
          `SELECT s.* FROM session_schedules s
           LEFT JOIN job_queue j ON j.id = s.pending_job_id AND j.status IN ('pending', 'processing')
           WHERE s.status = 'active' AND j.id IS NULL`
        )
        .all() as Row[]
    ).map(toSchedule);
  }

  reserveExternalDelivery(schedule: SessionSchedule, messageId: string): boolean {
    return this.marked(
      schedule.id,
      () =>
        this.db
          .prepare(`UPDATE session_schedules SET last_message_id = ?, delivery_receipt = NULL,
      last_outcome = 'sending', updated_at = ? WHERE id = ? AND status = 'active'
      AND pending_job_id IS ? AND last_message_id IS NOT ?`)
          .run(messageId, Date.now(), schedule.id, schedule.pendingJobId, messageId).changes > 0,
      schedule
    );
  }

  releaseExternalDelivery(schedule: SessionSchedule, messageId: string): void {
    this.marked(
      schedule.id,
      () =>
        this.db.run(
          `UPDATE session_schedules SET last_message_id = ?, last_outcome = ?, updated_at = ?
      WHERE id = ? AND last_message_id = ? AND last_outcome = 'sending' AND delivery_receipt IS NULL`,
          schedule.lastMessageId,
          schedule.lastOutcome,
          Date.now(),
          schedule.id,
          messageId
        ).changes > 0,
      schedule
    );
  }

  saveDeliveryReceipt(id: string, messageId: string, receipt: unknown): void {
    this.marked(
      id,
      () =>
        this.db.run(
          'UPDATE session_schedules SET delivery_receipt = ? WHERE id = ? AND last_message_id = ?',
          JSON.stringify(receipt),
          id,
          messageId
        ).changes > 0
    );
  }

  deliveryReceipt(id: string, messageId: string): unknown {
    const row = this.db
      .prepare(
        'SELECT delivery_receipt FROM session_schedules WHERE id = ? AND last_message_id = ?'
      )
      .get(id, messageId) as { delivery_receipt: string | null } | null;
    return row?.delivery_receipt ? JSON.parse(row.delivery_receipt) : null;
  }

  countDue(id: string, jobId: string, dueAt: number, now: number): SessionSchedule | null {
    this.marked(
      id,
      () =>
        this.db
          .prepare(`UPDATE session_schedules SET last_run_at = ?, updated_at = ? WHERE id = ? AND status = 'active'
      AND pending_job_id = ? AND (last_run_at IS NULL OR last_run_at < ?)`)
          .run(now, now, id, jobId, dueAt).changes > 0
    );
    const row = this.get(id);
    return row?.status === 'active' && row.pendingJobId === jobId ? row : null;
  }

  progressKey(schedule: SessionSchedule): string | null {
    const target = schedule.target;
    if (target.adapter !== 'hyperneo' || target.daemon) return null;
    const input = this.db
      .prepare(`SELECT MAX(seq) AS seq FROM sdk_messages
      WHERE session_id = ? AND message_type = 'user' AND input_kind IN ('human', 'task')`)
      .get(target.id) as { seq: number | null };
    const asks = this.db
      .prepare(`SELECT id, title, request, status, outcome FROM neo_matters
      WHERE session_id = ? ORDER BY id`)
      .all(target.id);
    const todos = this.db
      .prepare(`SELECT t.id, t.title, t.state, t.done_when, t.check_json
      FROM neo_todos t JOIN neo_matters a ON a.id = t.matter_id WHERE a.session_id = ? ORDER BY t.id`)
      .all(target.id);
    return input.seq || asks.length || todos.length
      ? JSON.stringify([input.seq, asks, todos])
      : null;
  }

  recordOutcome(
    schedule: SessionSchedule,
    outcome: string,
    digest: string | null,
    messageId: string | null
  ): boolean {
    return this.marked(
      schedule.id,
      () =>
        this.db
          .prepare(`UPDATE session_schedules SET last_outcome = ?,
      last_skip_reason = ?, facts_digest = ?, last_message_id = ?,
      due_count = ?, updated_at = ? WHERE id = ? AND status = 'active' AND pending_job_id = ?`)
          .run(
            outcome,
            skipReason(outcome),
            digest,
            messageId,
            outcome === 'fired' || outcome === 'progress' ? 0 : schedule.dueCount,
            Date.now(),
            schedule.id,
            schedule.pendingJobId
          ).changes > 0,
      schedule
    );
  }

  setPending(id: string, expectedJobId: string | null, jobId: string, nextRunAt: number): boolean {
    return this.marked(
      id,
      () =>
        this.db.run(
          `UPDATE session_schedules SET pending_job_id = ?, next_run_at = ?, updated_at = ?
         WHERE id = ? AND pending_job_id IS ?`,
          jobId,
          nextRunAt,
          Date.now(),
          id,
          expectedJobId
        ).changes > 0
    );
  }

  setStatus(
    id: string,
    from: SessionScheduleStatus,
    to: SessionScheduleStatus,
    expectedJobId: string | null,
    pending: { jobId: string; nextRunAt: number } | null
  ): boolean {
    return this.marked(
      id,
      () =>
        this.db
          .prepare(
            `UPDATE session_schedules SET status = ?, pending_job_id = ?, next_run_at = ?, updated_at = ?
           WHERE id = ? AND status = ? AND pending_job_id IS ?`
          )
          .run(
            to,
            pending?.jobId ?? null,
            pending?.nextRunAt ?? null,
            Date.now(),
            id,
            from,
            expectedJobId
          ).changes > 0
    );
  }

  delete(id: string, expectedJobId: string | null): boolean {
    return this.marked(id, () => {
      const deleted =
        this.db
          .prepare('DELETE FROM session_schedules WHERE id = ? AND pending_job_id IS ?')
          .run(id, expectedJobId).changes > 0;
      if (deleted)
        this.db.run(
          `DELETE FROM session_schedule_runs WHERE fired_at <= ?
          AND schedule_id NOT IN (SELECT id FROM session_schedules)`,
          Date.now() - 86_400_000
        );
      return deleted;
    });
  }
}
