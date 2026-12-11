import { expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { frontSessionId } from '../../../../src/lib/neo/front-mode.ts';
import { neoIntakeMessage } from '../../../../src/lib/neo/intake.ts';
import { bindGateway, DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { NeoConversationAskRepository } from '../../../../src/storage/repositories/neo-conversation-ask-repository.ts';
import { neoHumanInputReads } from '../../../../src/storage/repositories/neo-human-input-worker.ts';
import { NeoRepository } from '../../../../src/storage/repositories/neo-repository.ts';
import { SDKMessageRepository } from '../../../../src/storage/repositories/sdk-message-repository.ts';
import { SessionRepository } from '../../../../src/storage/repositories/session-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTestSession } from '../../../helpers/database.ts';

const conversationId = '10000000-0000-4000-8000-000000000001';
const root = `neo:${conversationId}`;
const front = frontSessionId(conversationId);
const [received, waiting, unknown] = [1, 2, 3].map(
  (n) => `20000000-0000-4000-8000-00000000000${n}`
);

test('human input checks run in the database worker and keep each session to its own messages', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'human-input-'));
  const path = join(dir, 'synthetic.db');
  const db = new Database(path);
  const worker = new Database(path);
  try {
    runMigrations(db, () => {});
    createTables(db);
    const sessions = new SessionRepository(db);
    for (const id of [root, front, 'other']) sessions.createSession(createTestSession(id));
    const repo = new NeoRepository(db);
    repo.reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
    repo.conversationId();
    const asks = new NeoConversationAskRepository(db);
    const messages = new SDKMessageRepository(db);
    const prompt = (requestId: string) =>
      neoIntakeMessage({ sessionId: root, requestId, content: 'Hello' });
    for (const requestId of [received, waiting])
      asks.append({
        conversationId,
        requestId,
        askOrigin: { sessionId: root, messageId: requestId },
        content: 'Hello',
      });
    messages.saveUserMessage(root, prompt(received), 'consumed');
    messages.saveUserMessage(root, prompt(waiting), 'deferred');
    messages.saveUserMessage(front, { ...prompt(waiting), session_id: front }, 'submitted');
    bindGateway(db, new DbGateway(path, worker));
    const onMain = spyOn(db, 'prepare');
    const gateway = new DbGateway(path, worker);
    const ids = [received, waiting, unknown];

    const found = await gateway.call(neoHumanInputReads, 'received', root, ids);
    expect(found.map((ask) => ask?.requestId ?? null)).toEqual([received, null, null]);
    expect(await gateway.call(neoHumanInputReads, 'received', 'other', [received])).toEqual([null]);

    const repliable = (sessionId: string, messageIds: string[]) =>
      gateway.call(neoHumanInputReads, 'repliable', sessionId, messageIds);
    expect(await repliable(root, [received])).toBe(true);
    expect(await repliable(root, [received, waiting])).toBe(true);
    expect(await repliable(root, [received, unknown])).toBe(false);
    expect(await repliable(front, [waiting])).toBe(true);
    expect(await repliable(front, [waiting, received])).toBe(false);
    expect(await repliable('other', [received])).toBe(false);
    expect(onMain).not.toHaveBeenCalled();
  } finally {
    worker.close();
    db.close();
    rmSync(dir, { recursive: true });
  }
});
