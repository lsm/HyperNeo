import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test';
import type { MessageHub } from '@hyperneo/shared';
import type { WorkAdapter, WorkSessionFact } from '../../../../src/lib/drivers/types.ts';
import { InternalEventBus } from '../../../../src/lib/internal-event-bus.ts';
import type { SessionManager } from '../../../../src/lib/session/session-manager.ts';
import { createTestDb } from '../../../helpers/database.ts';
import { createNeoService } from '../../helpers/neo-service.ts';
import { createMailboxTestDb } from '../../../helpers/mailbox-test-db.ts';
import {
  NEO_DRIVER_REFRESH,
  refreshNeoDriverWork,
  startDriverRefresh,
} from '../../../../src/lib/neo/driver-refresh.ts';

describe('refreshNeoDriverWork', () => {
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
      expect(await refreshNeoDriverWork(service)).toEqual({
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
      const first = refreshNeoDriverWork(service);
      await started.promise;
      scan = async () => session('done');
      expect(await refreshNeoDriverWork(service)).toEqual({
        refreshed: false,
      });
      expect(statuses()).toEqual([{ id: 'a', status: 'done' }]);
      expect(refresh).toHaveBeenCalledTimes(1);
      slow.resolve();
      expect(await first).toEqual({ refreshed: true });
      expect(await refreshNeoDriverWork(service)).toEqual({
        refreshed: true,
      });
      expect(refresh).toHaveBeenCalledTimes(2);
    });

    test('a failed session sync does not stop the todo sweep', async () => {
      service.workAdapters = () => {
        throw new Error('adapters unavailable');
      };
      const refresh = spyOn(service.todoRunner, 'refresh').mockResolvedValue(undefined);
      expect(await refreshNeoDriverWork(service)).toEqual({
        refreshed: true,
      });
      expect(refresh).toHaveBeenCalledTimes(1);
    });
  });
});

describe('startDriverRefresh', () => {
  test('gives the todo sweep a lead while keeping the checks on a fixed cadence', async () => {
    const mailbox = createMailboxTestDb();
    jest.useFakeTimers();
    const now = Date.now();
    const check = mock(() => {});
    const stop = startDriverRefresh(mailbox.jobQueue, [{ check }]);
    try {
      jest.advanceTimersByTime(55_000);
      await Promise.resolve();
      const [sweep] = mailbox.jobQueue.dequeue(NEO_DRIVER_REFRESH);
      expect(sweep?.runAt).toBe(now + 55_000);
      expect(check).not.toHaveBeenCalled();

      jest.advanceTimersByTime(5_000);
      await Promise.resolve();
      expect(check).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(60_000);
      await Promise.resolve();
      expect(check).toHaveBeenCalledTimes(2);
      expect(
        mailbox.jobQueue.listJobs({ queue: NEO_DRIVER_REFRESH, status: 'pending' })
      ).toHaveLength(1);
    } finally {
      stop();
      jest.useRealTimers();
      mailbox.close();
    }
  });
});
