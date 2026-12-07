import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import type { NeoPublication } from '../../../packages/shared/src/types/neo-publication.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { DevicePairingRepository } from '../../../packages/daemon/src/storage/repositories/device-pairing-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { verifyAnsweredCardsWeb } from './answered-card-records-web.ts';

const run = resolve(process.argv.at(-1)!);
const language = process.argv[2];
assert(language === 'en' || language === 'zh-Hans');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'));
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o755);

const conversationId = '10000000-0000-4000-8000-000000000002';
const root = `neo:${conversationId}`;
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: createLocalSocket,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
hub.registerTransport(transport);

try {
  assert.notEqual(app.server.port, 8399);
  await app.jobProcessor.stop();
  await app.db.updateGlobalSettings({ language });
  const db = app.db.getDatabase();
  const now = new Date().toISOString();
  await app.db.createSession({
    id: root, title: 'Synthetic Neo', workspacePath: run, createdAt: now, lastActiveAt: now,
    status: 'active', config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  db.prepare('INSERT INTO neo_conversation (singleton, id, created_at) VALUES (1, ?, 0)').run(conversationId);
  const zh = language === 'zh-Hans';
  const ask = db.prepare(`INSERT INTO neo_matters (id, session_id, title, request, status, created_at, updated_at)
    VALUES (?, ?, ?, '', 'open', 1, 1)`);
  const question = db.prepare(`INSERT INTO neo_questions (id, matter_id, text, kind, created_at)
    VALUES (?, ?, ?, 'yesno', ?)`);
  const createdAt = Date.now() - 10_000;
  const seed = (id: string, title: string, text: string) => {
    ask.run(id, root, title);
    question.run(id, id, text, createdAt);
  };
  seed('release', zh ? '发布计划' : 'Publish the plan', zh ? '发布这份计划吗？' : 'Publish this plan?');
  seed('venue', zh ? '确认场地' : 'Confirm the venue', zh ? '确认新的场地吗？' : 'Confirm the new venue?');
  question.run('old-venue-a', 'venue', 'Old venue A?', createdAt);
  question.run('old-venue-b', 'venue', 'Old venue B?', createdAt);
  seed('refreshments', zh ? '预订茶点' : 'Book refreshments', zh ? '要预订茶点吗？' : 'Book refreshments?');
  seed('timing', zh ? '确认时间' : 'Confirm the time', zh ? '确认这个时间吗？' : 'Confirm this time?');

  await transport.initialize();
  const rpc = <T>(name: string, input: object) => hub.request<T>('operation.invoke', { name, input });
  const send = async (content: string, replyTo?: { kind: 'message' | 'ask'; id: string }) => {
    const requestId = crypto.randomUUID();
    const receipt = await rpc<{ ok: boolean }>('neo.message.send', { sessionId: root, requestId, content, replyTo });
    assert.equal(receipt.ok, true, JSON.stringify(receipt));
    const rows = db.prepare('SELECT id FROM sdk_messages WHERE session_id = ? AND sdk_uuid = ?')
      .all(root, requestId) as { id: string }[];
    assert.equal(rows.length, 1);
    await app.db.writeSDKMessage('updateMessageStatus', rows.map(({ id }) => id), 'consumed');
    return requestId;
  };
  const mcp = createOperationMcpHandler(
    () => app.sessionManager.getOperationRegistry(),
    () => ({ sessionId: root, role: 'neo' })
  );
  const publish = async (text: string, card: string | { questionId: string; askId: string; sourceMessageIds: string[] }) => {
    const result = await mcp({ name: 'neo.publication.publish', input: {
      requestId: crypto.randomUUID(), text,
      ...(typeof card === 'string'
        ? { card: { questionId: card } }
        : { cardReply: { ...card, mutationId: crypto.randomUUID() } }),
    } });
    const receipt = JSON.parse(result.content[0].text);
    assert.equal(receipt.accepted, true, JSON.stringify(receipt));
    return (receipt.publication as NeoPublication).publicationId;
  };
  const source = await send(zh ? '请核对一下时间。' : 'Please double-check the time.', { kind: 'ask', id: 'timing' });
  const quote = await publish(zh ? '我已回复时间问题。' : 'I replied about the time.', {
    askId: 'timing', questionId: 'timing', sourceMessageIds: [source],
  });
  await publish(zh ? '请确认这个时间。' : 'Please confirm the time.', 'timing');
  assert.equal((await rpc<{ ok: boolean }>('neo.question.answer', { questionId: 'timing', answer: 'yes' })).ok, true);
  db.prepare("UPDATE neo_questions SET answered_at = 1 WHERE id = 'timing'").run();
  const historical = db.prepare(`INSERT INTO neo_questions
    (id, matter_id, text, kind, state, answer, answered_at, answered_by, created_at)
    VALUES (?, 'timing', ?, 'yesno', 'answered', '"yes"', ?, 'button', 1)`);
  for (let index = 0; index < 30; index++)
    historical.run(`past-${index}`, zh ? '先前的确认' : 'Earlier confirmation', index + 2);
  await send(zh ? '保留这条引用。' : 'Keep this quote.', { kind: 'message', id: quote });
  await publish(zh ? '预订前请确认。' : 'Please confirm before booking.', 'refreshments');
  db.prepare("UPDATE neo_questions SET state = 'retired' WHERE id = 'refreshments'").run();
  await publish(zh ? '请确认第一个场地。' : 'Please confirm the first venue.', 'old-venue-a');
  await publish(zh ? '请确认备用场地。' : 'Please confirm the alternate venue.', 'old-venue-b');
  db.prepare("UPDATE neo_questions SET state = 'retired', replaced_by = 'venue' WHERE id IN ('old-venue-a', 'old-venue-b')").run();
  await publish(zh ? '准备好后请确认发布。' : 'Please confirm when the plan is ready.', 'release');
  await Bun.sleep(5);
  await send(zh ? '我已经检查过计划了。' : 'I’ve reviewed the plan.');
  const pair = new DevicePairingRepository(db).createCode('human', null, true, Date.now());
  await verifyAnsweredCardsWeb(app, run, language, 'reference', pair.code, 'message-card-reference-web.mjs');
  const answers = db.prepare("SELECT id, answer, answered_by FROM neo_questions WHERE id IN ('release', 'venue') ORDER BY id").all();
  assert.deepEqual(answers, ['release', 'venue'].map((id) => ({ id, answer: '"yes"', answered_by: 'button' })));
  console.log(`Verified ${answers.length} browser button answers entered through the human RPC.`);
} finally {
  await transport.close();
  await app.cleanup();
}
