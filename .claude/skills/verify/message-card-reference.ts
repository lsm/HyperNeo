import assert from 'node:assert/strict';
import { copyFileSync, chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import type { NeoPublication } from '../../../packages/shared/src/types/neo-publication.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'));
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o755);

const conversationId = '10000000-0000-4000-8000-000000000002';
const root = `neo:${conversationId}`;
const other = 'neo:10000000-0000-4000-8000-000000000003';
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
const observed: Record<string, unknown> = {};
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: createLocalSocket,
});
hub.registerTransport(transport);

try {
  assert.notEqual(app.server.port, 8399);
  await app.jobProcessor.stop();
  const db = app.db.getDatabase();
  const now = new Date().toISOString();
  await app.db.createSession({
    id: root, title: 'Synthetic Neo', workspacePath: run, createdAt: now, lastActiveAt: now,
    status: 'active', config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  db.prepare('INSERT OR REPLACE INTO neo_conversation (singleton, id, created_at) VALUES (1, ?, 0)').run(conversationId);
  const ask = db.prepare(`INSERT INTO neo_asks (id, session_id, parent_id, title, request, status, created_at, updated_at)
    VALUES (?, ?, ?, 'Confirm', '', 'open', 1, 1)`);
  ask.run('parent', root, null);
  ask.run('child', other, 'parent');
  ask.run('foreign-parent', other, null);
  ask.run('foreign-child', root, 'foreign-parent');
  const question = db.prepare(`INSERT INTO neo_questions (id, ask_id, session_id, text, kind, state, held_at, created_at)
    VALUES (?, ?, ?, 'Proceed?', 'yesno', ?, ?, 1)`);
  question.run('open', 'child', null, 'open', null);
  question.run('second', 'parent', null, 'open', null);
  question.run('foreign', 'foreign-child', null, 'open', null);
  question.run('standalone', null, root, 'open', null);
  question.run('retired', 'parent', null, 'retired', null);
  question.run('held', 'parent', null, 'open', 1);

  const mcp = createOperationMcpHandler(
    () => app.sessionManager.getOperationRegistry(),
    () => ({ sessionId: root, role: 'neo' })
  );
  const invoke = async (name: string, input: object) => {
    const result = await mcp({ name, input });
    const receipt = JSON.parse(result.content[0].text);
    assert.notEqual(result.isError, true, JSON.stringify(receipt));
    return receipt;
  };
  const publish = (requestId: string, questionId: string, text = 'Press Confirm.') =>
    invoke('neo.publication.publish', { requestId, text, card: { questionId } });
  const refuse = async (questionId: string, reason: string, state?: string) => {
    const receipt = await publish('reusable', questionId);
    observed[questionId] = receipt;
    assert.equal(receipt.accepted, false);
    assert.equal(receipt.reason, reason);
    if (state) assert(receipt.detail?.includes(state));
  };

  const first = await publish('original', 'open');
  observed.first = first;
  assert.equal(first.accepted, true);
  assert.equal(first.created, true);
  assert.deepEqual(first.publication.card, { askId: 'child', questionId: 'open' });

  await transport.initialize();
  const rpc = <T>(name: string, input: object) =>
    hub.request<T>('operation.invoke', { name, input });
  const answer = await rpc<{ ok: boolean }>('neo.question.answer', { questionId: 'open', answer: 'yes' });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const retry = await publish('original', 'open');
  observed.retry = retry;
  assert.equal(retry.accepted, true);
  assert.equal(retry.created, false);
  assert.deepEqual(retry.publication, first.publication);
  for (const [questionId, text] of [['open', 'Different text.'], ['retired', 'Press Confirm.']]) {
    const conflict = await publish('original', questionId, text);
    assert.equal(conflict.accepted, false);
    assert.match(conflict.reason, /^publication_conflict\b/);
  }
  for (const id of ['unknown', 'foreign', 'standalone']) await refuse(id, 'unknown_card');
  for (const [id, state] of [['open', 'answered'], ['retired', 'retired'], ['held', 'held']]) {
    await refuse(id, 'card_not_open', state);
  }
  const reused = await publish('reusable', 'second');
  assert.equal(reused.accepted, true);
  assert.equal(reused.created, true);

  const page = await rpc<{ ok: boolean; items: NeoPublication[] }>('neo.publication.read', { conversationId });
  assert.equal(page.ok, true);
  const cards = page.items.map(({ card }) => card);
  assert.deepEqual(cards, [first.publication.card, { askId: 'parent', questionId: 'second' }]);
  observed.pageCards = cards;
  process.stdout.write(`Verified 6 refusals, 2 conflicts, 1 identical retry and ${cards.length} stored publications.\n`);
} finally {
  await transport.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(observed, null, 2));
}
