import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { DbGateway } from '../../../../src/storage/db-gateway/db-gateway';
import { sessionScheduleProgressReads } from '../../../../src/storage/repositories/session-schedule-progress-worker';
import {
  type NewSessionSchedule,
  SessionScheduleRepository,
} from '../../../../src/storage/repositories/session-schedule-repository';
import { createTables, runMigrations } from '../../../../src/storage/schema';
import { Database } from '../../../../src/storage/sqlite-compat';

describe('schedule owner projection', () => {
  const owner = 'neo:alpha';
  const other = 'neo:beta';
  const local = { adapter: 'hyperneo', id: owner };
  const unregistered = { adapter: 'neo', id: 'alpha' };
  const worker = { adapter: 'codex-desktop', id: 'thread' };
  let db: Database;
  let gateway: DbGateway;
  let schedules: SessionScheduleRepository;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    gateway = new DbGateway(':memory:', db);
    schedules = new SessionScheduleRepository(db);
  });

  afterEach(async () => {
    await gateway.close();
    db.close();
  });

  const add = (
    sourceId: string,
    target: NewSessionSchedule['target'],
    createdBySession: string | null = owner,
    sourceKind = 'reminder'
  ) =>
    schedules.create(
      {
        sourceId,
        sourceKind,
        target,
        createdBySession,
        note: 'Check the report',
        cadence: { kind: 'every', everyMs: 60000 },
        nudgeEvery: 1,
      },
      61000,
      1000
    );

  const list = async (id = owner) =>
    (await gateway.call(sessionScheduleProgressReads, 'listOwned', id))
      .map((row) => row.sourceId)
      .sort();

  test('the creator keeps delegated reminders across destinations and lifecycle states', async () => {
    add('local', local);
    add('external', worker);
    add('alias', unregistered);
    const paused = add('paused', { ...worker, daemon: 'remote' });
    const done = add('done', { adapter: 'hyperneo', id: 'worker' });
    expect(schedules.setStatus(paused.id, 'active', 'paused', null, null)).toBe(true);
    expect(schedules.setStatus(done.id, 'active', 'done', null, null)).toBe(true);
    add('other', worker, other);
    add('internal', local, owner, 'memory_review');
    add('wake', worker, owner, 'self_wake');
    expect(await list()).toEqual(['alias', 'done', 'external', 'local', 'paused']);
    expect(await list(other)).toEqual(['other']);
  });

  test('delegation to another conversation stays visible only to its creator', async () => {
    add('direct', local, other);
    add('alias', unregistered, other);
    expect(await list(other)).toEqual(['alias', 'direct']);
    expect(await list()).toEqual([]);
  });

  test('an explicit null daemon is an invalid work reference, not proof of local ownership', async () => {
    const row = add('invalid', local, null);
    db.prepare('UPDATE session_schedules SET target = ? WHERE id = ?').run(
      JSON.stringify({ ...local, daemon: null }),
      row.id
    );
    expect(await list()).toEqual([]);
  });

  test('only unambiguous local targets can recover missing creator information', async () => {
    add('direct', local, null);
    add('alias', unregistered, null);
    add('remote', { ...local, daemon: 'remote' }, null);
    add('remote-alias', { ...unregistered, daemon: 'remote' }, null);
    add('collision', { ...worker, id: owner }, null);
    add('bare', { ...local, id: 'alpha' }, null);
    add('empty', local, '');
    expect(await list()).toEqual(['direct']);
    expect(await list(other)).toEqual([]);
    expect(await list('alpha')).toEqual([]);
    expect(await list('neo:')).toEqual([]);
  });
});
