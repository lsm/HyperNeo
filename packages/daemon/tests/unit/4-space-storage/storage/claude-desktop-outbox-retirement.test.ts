import { describe, expect, test } from 'bun:test';
import { createTables } from '../../../../src/storage/schema';
import { Database } from '../../../../src/storage/sqlite-compat';
import { retireClaudeDesktopOutbox } from '../../../../src/storage/repositories/claude-desktop-outbox-retirement';
import { JobQueueRepository } from '../../../../src/storage/repositories/job-queue-repository';
import { ChangeRecorder } from '../../../../src/storage/db-gateway/db-op';

const sid = '3b286924-739c-487d-82d2-c3e36fd5ed36';

describe('retireClaudeDesktopOutbox', () => {
  test('closes waiting bridge jobs once and tells each sender whether to resend', () => {
    const db = new Database(':memory:');
    createTables(db);
    const jobs = new JobQueueRepository(db);
    const add = (queue: string, extra: Record<string, unknown> = {}) =>
      jobs.enqueue({
        queue,
        payload: { sessionId: sid, from: 'session:neo', kind: 'submit', text: 'hi', ...extra },
        maxRetries: 0,
      }).id;
    const queued = add(`claude_desktop_mods:${sid}:submit`);
    const claimed = add(`claude_desktop_mods:${sid}:submit`, { instanceId: `${sid}:1:1` });
    const other = add('unrelated');
    const run = () => retireClaudeDesktopOutbox.run(db, null, new ChangeRecorder());

    expect(run()).toBe(2);
    expect(run()).toBe(0);

    expect([queued, claimed, other].map((id) => jobs.getJob(id)?.status)).toEqual([
      'dead',
      'dead',
      'pending',
    ]);
    const notices = jobs
      .listJobs({ queue: 'mailbox', oldestFirst: true })
      .map((job) => JSON.stringify(job.payload));
    expect(notices).toHaveLength(2);
    expect(notices.find((n) => n.includes(queued))).toContain('It was not delivered');
    expect(notices.find((n) => n.includes(claimed))).toContain('may already have reached');
    db.close();
  });
});
