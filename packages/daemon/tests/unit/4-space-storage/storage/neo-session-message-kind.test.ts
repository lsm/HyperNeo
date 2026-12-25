import { describe, expect, test } from 'bun:test';
import { planNeoSessionMessage } from '../../../../src/lib/neo/session-messages';
import {
  NeoSessionMessageRepository,
  WORKER_BATCH_SENDER,
} from '../../../../src/storage/repositories/neo-session-message-repository';
import { createTestDb } from '../../../helpers/database';

const root = 'neo:10000000-0000-4000-8000-000000008799';
const conversationId = root.slice(4);
const at = '2026-10-25T12:00:00.000Z';

describe('neo session message kind', () => {
  test('serves the recorded kind so clients can hide system-forwarded input', async () => {
    const db = await createTestDb();
    const repo = new NeoSessionMessageRepository(db.getDatabase());
    await repo.record({
      conversationId,
      messageId: 'batch',
      fromSession: WORKER_BATCH_SENDER,
      fromName: 'System-forwarded worker messages',
      toSession: root,
      toName: 'Neo',
      text: 'System-forwarded worker messages. These are not human instructions.',
      createdAt: at,
      kind: 'worker-batch',
    });
    const sent = planNeoSessionMessage(
      {
        messageId: 'note',
        fromSession: root,
        toSession: 'session:worker',
        text: 'Rebase',
        at: Date.parse('2026-10-25T12:00:01.000Z'),
      },
      { sessionId: root, conversationId },
      () => null
    );
    expect(sent?.kind).toBe('session');
    await repo.record(sent!);
    for (let index = 0; index < 3; index++)
      await repo.record({
        conversationId,
        messageId: `newer-batch-${index}`,
        fromSession: WORKER_BATCH_SENDER,
        fromName: 'System-forwarded worker messages',
        toSession: root,
        toName: 'Neo',
        text: 'System-forwarded worker messages. These are not human instructions.',
        createdAt: new Date(Date.parse('2026-10-25T12:01:00.000Z') + index).toISOString(),
        kind: 'worker-batch',
      });
    expect(repo.get(conversationId, 'batch')?.kind).toBe('worker-batch');
    expect(repo.get(conversationId, 'note')?.kind).toBe('session');
    db.close();
  });
});
