import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import type { MessageHub } from '@hyperneo/shared';
import type { WorkAdapter, WorkSessionFact } from '../../../../src/lib/drivers/types.ts';
import { InternalEventBus } from '../../../../src/lib/internal-event-bus.ts';
import type { SessionManager } from '../../../../src/lib/session/session-manager.ts';
import { createTestDb } from '../../../helpers/database.ts';
import { createNeoService } from '../../helpers/neo-service.ts';
import { createMailboxTestDb, type MailboxTestDb } from '../../../helpers/mailbox-test-db.ts';
import {
  NEO_DRIVER_REFRESH,
  refreshNeoDriverWork,
  scheduleDriverRefresh,
} from '../../../../src/lib/neo/driver-refresh.ts';
import type { NeoService } from '../../../../src/lib/neo/service.ts';

describe('refreshNeoDriverWork', () => {
  let mailbox: MailboxTestDb;
  beforeEach(() => {
    mailbox = createMailboxTestDb();
  });
  afterEach(() => mailbox.close());

  test('keeps one next run scheduled and refreshes even when a refresh fails', async () => {
    const before = Date.now();
    await scheduleDriverRefresh(mailbox.jobQueue);
    await scheduleDriverRefresh(mailbox.jobQueue);
    expect(mailbox.rowCount()).toBe(1);
    expect(mailbox.rows()[0].run_at).toBeGreaterThanOrEqual(before + 60_000);
    mailbox.db.prepare('UPDATE job_queue SET run_at = 0').run();
    mailbox.jobQueue.dequeue(NEO_DRIVER_REFRESH);
    let calls = 0;
    const service = {
      syncWorkSessions: async () => 0,
      refreshDriverWork: async () => {
        calls++;
        expect(
          mailbox.jobQueue.listJobs({ queue: NEO_DRIVER_REFRESH, status: 'pending' })
        ).toHaveLength(1);
        throw new Error('laptop asleep');
      },
    } as unknown as NeoService;
    await expect(refreshNeoDriverWork(mailbox.jobQueue, service, [])).rejects.toThrow(
      'laptop asleep'
    );
    expect(calls).toBe(1);
  });

  describe('with saved sessions', () => {
    let db: Awaited<ReturnType<typeof createTestDb>>;
    let service: ReturnType<typeof createNeoService>;
    let scan: () => Promise<WorkSessionFact[]>;
    const statuses = () =>
      db.getDatabase().prepare('SELECT id, status FROM work_sessions ORDER BY id').all();
    const session = (status: WorkSessionFact['status']): WorkSessionFact[] => [
      { id: 'a', name: 'Alpha', status, lastActivityAt: 1 },
    ];
    beforeEach(async () => {
      db = await createTestDb();
      service = createNeoService(
        db,
        {} as SessionManager,
        { event: mock(() => {}) } as unknown as MessageHub,
        new InternalEventBus()
      );
      service.workAdapters = () => [
        { id: 'one', capabilities: [], find: () => [], sessions: () => scan() } as WorkAdapter,
      ];
      spyOn(service.sessionWatcher, 'watchSessions').mockResolvedValue(undefined);
    });
    afterEach(async () => {
      await service.dispose();
      db.close();
    });

    test('saves session statuses before the todo sweep reads them', async () => {
      scan = async () => session('running');
      let seen: unknown;
      spyOn(service.todoRunner, 'refresh').mockImplementation(async () => {
        seen = statuses();
      });
      expect(await refreshNeoDriverWork(mailbox.jobQueue, service, [])).toEqual({
        refreshed: true,
      });
      expect(seen).toEqual([{ id: 'a', status: 'running' }]);
    });

    test('a slow sweep does not hold up the next session sync, and is not run twice', async () => {
      const slow = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const refresh = spyOn(service.todoRunner, 'refresh').mockImplementation(() => {
        started.resolve();
        return slow.promise;
      });
      scan = async () => session('running');
      const first = refreshNeoDriverWork(mailbox.jobQueue, service, []);
      await started.promise;
      scan = async () => session('done');
      expect(await refreshNeoDriverWork(mailbox.jobQueue, service, [])).toEqual({
        refreshed: false,
      });
      expect(statuses()).toEqual([{ id: 'a', status: 'done' }]);
      expect(refresh).toHaveBeenCalledTimes(1);
      slow.resolve();
      expect(await first).toEqual({ refreshed: true });
      expect(await refreshNeoDriverWork(mailbox.jobQueue, service, [])).toEqual({
        refreshed: true,
      });
      expect(refresh).toHaveBeenCalledTimes(2);
    });

    test('a failed session sync does not stop the todo sweep', async () => {
      service.workAdapters = () => {
        throw new Error('adapters unavailable');
      };
      const refresh = spyOn(service.todoRunner, 'refresh').mockResolvedValue(undefined);
      expect(await refreshNeoDriverWork(mailbox.jobQueue, service, [])).toEqual({
        refreshed: true,
      });
      expect(refresh).toHaveBeenCalledTimes(1);
    });

    test('starts the driver checks after the todo sweep', async () => {
      scan = async () => [];
      const order: string[] = [];
      spyOn(service.todoRunner, 'refresh').mockImplementation(async () => {
        order.push('todos');
      });
      const checks = ['first', 'second'].map((name) => ({ check: () => order.push(name) }));
      await refreshNeoDriverWork(mailbox.jobQueue, service, checks);
      expect(order).toEqual(['todos', 'first', 'second']);
    });

    test('a slow or failed todo sweep does not hold up the driver checks', async () => {
      scan = async () => [];
      const check = mock(() => {});
      const slow = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const sweep = spyOn(service, 'refreshDriverWork');
      spyOn(service.todoRunner, 'refresh').mockImplementation(() => {
        started.resolve();
        return slow.promise;
      });
      const first = refreshNeoDriverWork(mailbox.jobQueue, service, [{ check }]);
      await started.promise;
      expect(check).not.toHaveBeenCalled();
      await refreshNeoDriverWork(mailbox.jobQueue, service, [{ check }]);
      expect(check).toHaveBeenCalledTimes(1);
      slow.resolve();
      await first;
      expect(check).toHaveBeenCalledTimes(2);
      sweep.mockRejectedValueOnce(new Error('laptop asleep'));
      await expect(refreshNeoDriverWork(mailbox.jobQueue, service, [{ check }])).rejects.toThrow(
        'laptop asleep'
      );
      expect(check).toHaveBeenCalledTimes(3);
    });

    test('a driver check that never ends does not keep the job running', async () => {
      scan = async () => [];
      spyOn(service.todoRunner, 'refresh').mockResolvedValue(undefined);
      const check = mock(() => new Promise<void>(() => {}));
      expect(await refreshNeoDriverWork(mailbox.jobQueue, service, [{ check }])).toEqual({
        refreshed: true,
      });
      expect(check).toHaveBeenCalledTimes(1);
    });
  });
});
