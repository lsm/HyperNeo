import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { SESSION_SCHEDULE_FIRE } from '../../../../src/lib/job-queue-constants';
import { gatewayFor } from '../../../../src/storage/db-gateway/db-gateway';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository';
import { reserveNeoConversation } from '../../../../src/storage/repositories/neo-conversation-reservation';
import { sessionScheduleCreateWrites } from '../../../../src/storage/repositories/session-schedule-create-write';
import {
  SessionScheduleRepository,
  type SessionScheduleCadence,
} from '../../../../src/storage/repositories/session-schedule-repository';
import { createTables, runMigrations } from '../../../../src/storage/schema/index';
import { Database } from '../../../../src/storage/sqlite-compat';

describe('sessionScheduleCreateWrites direct reminder', () => {
  let db: Database;
  const conversation = 'defe55ed-c3d8-4771-a496-d0de1275f51d';
  const owner = 'neo:' + conversation;
  const now = Date.UTC(2026, 0, 12, 8);
  const first = now + 60000;
  const draft = {
    owner,
    requestId: 'save-1',
    note: 'Call back',
    previewAt: now,
    cadence: { kind: 'every', everyMs: 60000 } as SessionScheduleCadence,
  };
  const save = (input = draft, time = now + 3000) =>
    gatewayFor(db).call(sessionScheduleCreateWrites, 'direct', input, time);
  const jobs = () => new JobQueueRepository(db).listJobs({ queue: SESSION_SCHEDULE_FIRE });
  const rows = () => new SessionScheduleRepository(db).list();

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    reserveNeoConversation(db, conversation, now);
  });
  afterEach(() => db.close());

  test('concurrent saves preserve the preview time and create one job in the current conversation', async () => {
    const results = await Promise.all([save(), save()]);
    expect(results.map((r) => r.ok && r.created).sort()).toEqual([false, true]);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({
      sourceKind: 'direct_reminder',
      createdBySession: owner,
      target: { adapter: 'hyperneo', id: owner },
      nextRunAt: first,
      createdAt: now + 3000,
    });
    expect(jobs()).toHaveLength(1);
    expect(jobs()[0].runAt).toBe(first);
    expect(await save(draft, first + 100)).toMatchObject({ ok: true, created: false });
  });

  test('a stale preview never silently rolls over to a different slot', async () => {
    expect(await save(draft, first)).toMatchObject({ ok: false, reason: 'preview_expired' });
    expect(await save({ ...draft, cadence: { kind: 'once', at: first } }, first + 1)).toMatchObject(
      { ok: false }
    );
    expect(await save({ ...draft, previewAt: first })).toMatchObject({ ok: false });
    expect(rows()).toHaveLength(0);
    expect(jobs()).toHaveLength(0);
  });

  test('a reused request cannot overwrite a different instruction or cadence', async () => {
    await save();
    for (const input of [
      { ...draft, note: 'Something else' },
      { ...draft, cadence: { kind: 'once' as const, at: first } },
    ]) {
      expect(await save(input)).toEqual({ ok: false, reason: 'request_conflict' });
    }
    expect(rows()[0].note).toBe(draft.note);
    expect(jobs()).toHaveLength(1);
  });

  test('a reset blocks even replays and keeps identical request ids independent across owners', async () => {
    await save();
    db.exec('DELETE FROM neo_conversation');
    expect(await save()).toEqual({ ok: false, reason: 'owner_changed' });
    reserveNeoConversation(db, 'other', now);
    expect(await save()).toEqual({ ok: false, reason: 'owner_changed' });
    expect(await save({ ...draft, owner: 'neo:other' })).toMatchObject({ ok: true, created: true });
    expect(jobs()).toHaveLength(2);
  });

  test('the writer checks the clock when it gets the request and rolls back an unlinked job', async () => {
    const stale = { ...draft, previewAt: Date.now() - 120000 };
    expect(await gatewayFor(db).call(sessionScheduleCreateWrites, 'direct', stale)).toEqual({
      ok: false,
      reason: 'preview_expired',
    });
    db.exec(
      'CREATE TRIGGER ignore_link BEFORE UPDATE OF pending_job_id ON session_schedules BEGIN SELECT RAISE(IGNORE); END'
    );
    await expect(save()).rejects.toThrow('Schedule lost its pending job');
    expect(rows()).toHaveLength(0);
    expect(jobs()).toHaveLength(0);
  });

  test('a failed enqueue rolls back the reminder and leaves the request reusable', async () => {
    db.exec(
      "CREATE TRIGGER refuse_job BEFORE INSERT ON job_queue BEGIN SELECT RAISE(ABORT, 'enqueue failed'); END"
    );
    await expect(save()).rejects.toThrow('enqueue failed');
    expect(rows()).toHaveLength(0);
    db.exec('DROP TRIGGER refuse_job');
    expect(await save()).toMatchObject({ ok: true, created: true });
    expect(jobs()).toHaveLength(1);
  });
});
