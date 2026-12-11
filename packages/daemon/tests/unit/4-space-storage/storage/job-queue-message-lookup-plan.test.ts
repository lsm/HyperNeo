import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository';
import { createTables, runMigrations } from '../../../../src/storage/schema/index';
import { Database } from '../../../../src/storage/sqlite-compat';

const QUEUE = 'neo_notes';
const match = (n: number) => ({ 'to.sessionId': 'neo', messageUuid: `message-${n}` });
const payload = (n: number) => ({
  to: { kind: 'session', sessionId: 'neo' },
  messageUuid: `message-${n}`,
});

describe('job lookups by message', () => {
  let db: Database;
  let plans: string[];
  let jobs: JobQueueRepository;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    plans = [];
    const prepare = db.prepare.bind(db);
    const watched = Object.assign(Object.create(db), {
      prepare: (sql: string) => {
        const statement = prepare(sql);
        if (!/^\s*SELECT \* FROM job_queue\s+WHERE queue/.test(sql)) return statement;
        const explain = (...args: never[]) =>
          plans.push(
            ...(prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map(
              (row) => row.detail
            )
          );
        return {
          get: (...args: never[]) => (explain(...args), statement.get(...args)),
          all: (...args: never[]) => (explain(...args), statement.all(...args)),
        };
      },
      transaction: db.transaction.bind(db),
    });
    jobs = new JobQueueRepository(watched);
    for (let n = 0; n < 50; n++) jobs.enqueue({ queue: QUEUE, payload: payload(n), createdAt: n });
    db.exec("UPDATE job_queue SET status = 'completed' WHERE created_at < 49");
  });
  afterEach(() => db.close());

  const expectMessageIndex = () => {
    const search = plans.filter((detail) => detail.includes('job_queue'));
    expect(search.length).toBeGreaterThan(0);
    for (const detail of search) expect(detail).toContain('idx_job_queue_message_uuid_lookup');
  };

  test('enqueueUniquePending finds an earlier message without reading the whole queue', () => {
    const again = (n: number) =>
      jobs.enqueueUniquePending({
        queue: QUEUE,
        payload: payload(n),
        matchPayload: match(n),
        activeStatuses: ['pending', 'completed'],
      });
    expect(again(7)).toBeNull();
    expect(again(99)?.payload).toEqual(payload(99));
    expectMessageIndex();
  });

  test('listActiveByPayload finds the waiting job without reading the whole queue', () => {
    expect(jobs.listActiveByPayload(QUEUE, match(49)).map((job) => job.payload)).toEqual([
      payload(49),
    ]);
    expect(jobs.listActiveByPayload(QUEUE, match(7))).toEqual([]);
    expectMessageIndex();
  });

  test('finds the latest note about a subject without reading the whole queue', () => {
    const note = (id: string, latestOnly: boolean) => ({
      to: { kind: 'session', sessionId: 'neo' },
      neoAttention: { kind: 'worker.report', subject: { type: 'worker', id }, latestOnly },
    });
    const about = (id: string) => ({
      'to.sessionId': 'neo',
      'neoAttention.kind': 'worker.report',
      'neoAttention.subject.type': 'worker',
      'neoAttention.subject.id': id,
      'neoAttention.latestOnly': true,
    });
    jobs.enqueue({ queue: QUEUE, payload: note('a', true), createdAt: 100 });
    const latest = jobs.enqueue({ queue: QUEUE, payload: note('a', true), createdAt: 101 });
    jobs.enqueue({ queue: QUEUE, payload: note('a', false), createdAt: 102 });
    jobs.enqueue({ queue: QUEUE, payload: note('b', true), createdAt: 103 });
    expect(jobs.getLatestByPayload(QUEUE, about('a'))?.id).toBe(latest.id);
    expect(jobs.getLatestByPayload(QUEUE, about('missing'))).toBeNull();
    const search = plans.filter((detail) => detail.includes('job_queue'));
    expect(search).toHaveLength(2);
    for (const detail of search) expect(detail).toContain('idx_job_queue_note_subject_lookup');
  });

  test('a null message id matches only jobs that hold null', () => {
    jobs.enqueue({ queue: QUEUE, payload: { messageUuid: null }, createdAt: 100 });
    expect(jobs.listActiveByPayload(QUEUE, { messageUuid: null })).toHaveLength(1);
    expect(jobs.getLatestByPayload(QUEUE, { messageUuid: null })?.payload).toEqual({
      messageUuid: null,
    });
  });
});
