import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createMailboxTestDb, type MailboxTestDb } from '../../../helpers/mailbox-test-db';
import { readDeliveryReconcile } from '../../../../src/storage/repositories/delivery-reconcile-read';
import { ChangeRecorder } from '../../../../src/storage/db-gateway/db-op';

describe('readDeliveryReconcile', () => {
  let fixture: MailboxTestDb;

  beforeEach(() => {
    fixture = createMailboxTestDb();
    fixture.db.exec('ALTER TABLE sdk_messages ADD COLUMN user_status_eligible INTEGER');
    const insertMessage = fixture.db.prepare(
      `INSERT INTO sdk_messages (id, session_id, message_type, sdk_message, timestamp, send_status, sdk_uuid, user_status_eligible)
       VALUES (?, ?, 'user', '{}', ?, ?, ?, 1)`
    );
    insertMessage.run('db-1', 's1', '2026-01-01T00:00:01.000Z', 'enqueued', 'u1');
    insertMessage.run('db-2', 's1', '2026-01-01T00:00:02.000Z', 'submitted', 'u2');
    insertMessage.run('db-3', 's2', '2026-01-01T00:00:03.000Z', 'enqueued', 'u3');
    const insertJob = fixture.db.prepare(
      `INSERT INTO job_queue (id, queue, status, payload, run_at, created_at)
       VALUES (?, 'message_delivery', ?, ?, 0, 0)`
    );
    insertJob.run('j1', 'pending', JSON.stringify({ sessionId: 's1', messageUuid: 'u2' }));
    insertJob.run('j2', 'completed', JSON.stringify({ sessionId: 's1', messageUuid: 'u1' }));
    insertJob.run('j3', 'pending', JSON.stringify({ sessionId: 's2', messageUuid: 'u3' }));
  });

  afterEach(() => fixture.close());

  it('returns the session active delivery uuids with the user messages of the status', () => {
    const changes = new ChangeRecorder();
    const read = (status: 'enqueued' | 'submitted') =>
      readDeliveryReconcile.run(fixture.db, { sessionId: 's1', status }, changes);
    const enqueued = read('enqueued');
    expect(enqueued.active).toEqual(['u2']);
    expect(enqueued.messages).toEqual([
      { dbId: 'db-1', uuid: 'u1', timestamp: Date.parse('2026-01-01T00:00:01.000Z') },
    ]);
    const submitted = read('submitted');
    expect(submitted.messages.map((m) => m.uuid)).toEqual(['u2']);
  });
});
