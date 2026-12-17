import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  NEO_REORGANIZE_EVERY_MS,
  NEO_REORGANIZE_IDLE_MS,
  NEO_TOPICS_REORGANIZE_NIGHTLY,
  planNeoNightlyReorganize,
  runNeoNightlyReorganize,
  scheduleNeoNightlyReorganize,
} from '../../../../src/lib/neo/reorganize-nightly.ts';
import { createMailboxTestDb, type MailboxTestDb } from '../../../helpers/mailbox-test-db.ts';

const now = 10 * NEO_REORGANIZE_EVERY_MS;

describe('planNeoNightlyReorganize', () => {
  test('runs once the human has been away long enough and the last run is old enough', () => {
    expect(planNeoNightlyReorganize(now, now - NEO_REORGANIZE_IDLE_MS, null)).toEqual({
      lastRunAt: now,
      nextAt: now + NEO_REORGANIZE_EVERY_MS,
      run: true,
    });
    expect(planNeoNightlyReorganize(now, null, now - NEO_REORGANIZE_EVERY_MS)).toMatchObject({
      run: true,
    });
  });

  test('waits for the human to go idle, then for the next day', () => {
    expect(planNeoNightlyReorganize(now, now - 1000, null)).toEqual({
      lastRunAt: null,
      nextAt: now - 1000 + NEO_REORGANIZE_IDLE_MS,
      run: false,
    });
    expect(planNeoNightlyReorganize(now, null, now - 1000)).toEqual({
      lastRunAt: now - 1000,
      nextAt: now - 1000 + NEO_REORGANIZE_EVERY_MS,
      run: false,
    });
  });
});

describe('runNeoNightlyReorganize', () => {
  let mailbox: MailboxTestDb;
  beforeEach(() => {
    mailbox = createMailboxTestDb();
  });
  afterEach(() => mailbox.close());

  async function claim(lastRunAt: number | null) {
    await scheduleNeoNightlyReorganize(mailbox.jobQueue, 0, lastRunAt);
    await scheduleNeoNightlyReorganize(mailbox.jobQueue, 0, lastRunAt);
    expect(mailbox.rowCount()).toBe(1);
    return mailbox.jobQueue.dequeue(NEO_TOPICS_REORGANIZE_NIGHTLY)[0];
  }
  const idleTopics = { topics: async () => [], wake: async () => true };
  const pending = () =>
    mailbox.jobQueue.listJobs({ queue: NEO_TOPICS_REORGANIZE_NIGHTLY, status: 'pending' });

  test('leaves topics alone while the human is active and checks back once they go idle', async () => {
    let runs = 0;
    const result = await runNeoNightlyReorganize(
      await claim(now - NEO_REORGANIZE_EVERY_MS),
      mailbox.jobQueue,
      {
        now: () => now,
        lastHumanAt: async () => now - 60_000,
        reorganize: async () => {
          runs++;
          return {
            cleanupPlanned: [],
            cleanupApplied: false,
            cleanupFailed: [],
          };
        },
        log: () => {},
        ...idleTopics,
      }
    );

    expect(result).toEqual({ ran: false, nextAt: now - 60_000 + NEO_REORGANIZE_IDLE_MS });
    expect(runs).toBe(0);
    expect(pending()[0].payload).toEqual({
      scope: 'neo',
      lastRunAt: now - NEO_REORGANIZE_EVERY_MS,
    });
  });

  function due(topics: { topic: string; count: number }[]) {
    const woken: { key: string; text: string }[] = [];
    const deps = {
      now: () => now,
      lastHumanAt: async () => null,
      reorganize: async () => ({ cleanupPlanned: [], cleanupApplied: false, cleanupFailed: [] }),
      log: () => {},
      topics: async () => topics,
      wake: async (key: string, text: string) => {
        woken.push({ key, text });
        return true;
      },
    };
    return { woken, deps };
  }

  test('gives Neo one turn with its picked topics and counts so it can fold one into another', async () => {
    const { woken, deps } = due([
      { topic: 'kids', count: 1 },
      { topic: 'Kids', count: 2 },
      { topic: '孩子', count: 4 },
    ]);
    await runNeoNightlyReorganize(await claim(null), mailbox.jobQueue, deps);
    expect(woken).toHaveLength(1);
    expect(woken[0].key).toBe(`neo-topic-tidy:${now}`);
    expect(woken[0].text).toContain('孩子 4, Kids 3');
    expect(woken[0].text).toContain('neo.topic.merge');
  });

  test('skips the topic turn when there is nothing to fold', async () => {
    const { woken, deps } = due([
      { topic: 'kids', count: 1 },
      { topic: 'Kids', count: 2 },
    ]);
    await runNeoNightlyReorganize(await claim(null), mailbox.jobQueue, deps);
    expect(woken).toEqual([]);
  });
});
