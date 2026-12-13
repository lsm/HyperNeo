import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestDb, createTestSession } from '../../../helpers/database';
import { neoIntakeMessage } from '../../../../src/lib/neo/intake';
import { createMailboxEntry, type MailboxMessageContent } from '../../../../src/lib/mailbox/entry';
import { NeoWakeQueueRepository } from '../../../../src/storage/repositories/neo-wake-queue-repository';
import {
  NeoConversationAskRepository,
  prepareNeoIntakeAsk,
  persistNeoIntakeTransaction,
} from '../../../../src/storage/repositories/neo-conversation-ask-repository';
import { NeoRepository } from '../../../../src/storage/repositories/neo-repository';

const conversationId = '10000000-0000-4000-8000-000000008723';
const sessionId = `neo:${conversationId}`;
const requestId = '20000000-0000-4000-8000-000000008723';

describe('human intake with held worker progress', () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  let root: string;
  let previous: string | undefined;
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'neo-human-batch-'));
    previous = process.env.HYPERNEO_DATA_DIR;
    process.env.HYPERNEO_DATA_DIR = root;
    db = await createTestDb();
    await db.createSession(createTestSession(sessionId));
    new NeoRepository(db.getDatabase()).reserveBinding({ sessionId, kind: 'neo', projectId: null });
  });
  afterEach(() => {
    db.close();
    if (previous === undefined) delete process.env.HYPERNEO_DATA_DIR;
    else process.env.HYPERNEO_DATA_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });

  const hold = (content: MailboxMessageContent) =>
    new NeoWakeQueueRepository(db.getDatabase()).hold(
      createMailboxEntry({
        to: { kind: 'session', sessionId },
        origin: 'session:synthetic-worker',
        messageUuid: crypto.randomUUID(),
        message: { type: 'user', parent_tool_use_id: null, message: { content } },
      })
    );
  const accept = (content: string) => {
    const prompt = neoIntakeMessage({ sessionId, requestId, content });
    const ledger = new NeoConversationAskRepository(db.getDatabase());
    expect(
      ledger.acceptPromptSync(
        conversationId,
        prompt,
        'immediate',
        db.getSDKMessageRepo(),
        db.getJobQueueRepo()
      )
    ).toMatchObject({ accepted: true });
    return { prompt, ledger };
  };

  test('intake preserves the human prompt and leaves held progress for a round', () => {
    hold('Worker note A');
    hold('Worker note B');
    const human = '  Keep my words inline, exactly.\n第二行。  ';
    const { prompt, ledger } = accept(human);
    const queue = db.getJobQueueRepo();
    expect(queue.listActiveByPayload('message_delivery', { sessionId })).toHaveLength(1);
    expect(db.getSDKMessageRepo().getStoredPromptsByUuid(sessionId, requestId)).toEqual([prompt]);
    expect(
      queue.listActiveByPayload('neo_notes', { 'to.sessionId': sessionId }, ['pending'])
    ).toHaveLength(2);
    expect(
      ledger.acceptPromptSync(conversationId, prompt, 'immediate', db.getSDKMessageRepo(), queue)
    ).toMatchObject({ accepted: true, created: false });
    expect(queue.listActiveByPayload('message_delivery', { sessionId })).toHaveLength(1);
  });

  test('a rolled-back intake leaves worker notes pending', () => {
    hold('Worker note survives rollback');
    const message = neoIntakeMessage({ sessionId, requestId, content: 'Human after rollback' });
    const ask = prepareNeoIntakeAsk(conversationId, message);
    if (!('value' in ask)) throw new Error('invalid fixture');
    const ledger = new NeoConversationAskRepository(db.getDatabase());
    expect(() =>
      db.getDatabase().transaction(() => {
        persistNeoIntakeTransaction(
          ask.value,
          message,
          'immediate',
          db.getDatabase(),
          ledger,
          db.getSDKMessageRepo(),
          db.getJobQueueRepo(),
          8,
          () => {}
        );
        throw new Error('rollback');
      })()
    ).toThrow('rollback');
    expect(ledger.list(conversationId)).toEqual([]);
    expect(db.getSDKMessageRepo().getStoredPromptsByUuid(sessionId, requestId)).toEqual([]);
    accept('Human after rollback');
    expect(db.getSDKMessageRepo().getStoredPromptsByUuid(sessionId, requestId)).toEqual([message]);
    expect(
      db
        .getJobQueueRepo()
        .listActiveByPayload('neo_notes', { 'to.sessionId': sessionId }, ['pending'])
    ).toHaveLength(1);
  });
});
