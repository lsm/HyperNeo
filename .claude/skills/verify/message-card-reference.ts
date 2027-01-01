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
  const ask = db.prepare(`INSERT INTO neo_matters (id, session_id, parent_id, title, request, status, created_at, updated_at)
    VALUES (?, ?, ?, 'Confirm', '', 'open', 1, 1)`);
  ask.run('parent', root, null);
  ask.run('child', other, 'parent');
  ask.run('foreign-parent', other, null);
  ask.run('foreign-child', root, 'foreign-parent');
  const question = db.prepare(`INSERT INTO neo_questions (id, matter_id, session_id, text, kind, state, held_at, created_at)
    VALUES (?, ?, ?, 'Proceed?', 'yesno', ?, ?, 1)`);
  question.run('open', 'child', null, 'open', null);
  question.run('second', 'parent', null, 'open', null);
  question.run('race', 'parent', null, 'open', null);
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
    if (state) {
      assert.equal(receipt.reason, reason);
      assert(receipt.detail?.includes(state));
    } else {
      assert.match(receipt.reason, new RegExp(`^${reason}: .+same requestId`));
    }
    return receipt;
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
  const gateway = app.db.gateway;
  const call = gateway.call;
  let answeredBeforeAppend = false;
  gateway.call = (async (...args: Parameters<typeof call>) => {
    if (args[0].name === 'neo.publications.write' && !answeredBeforeAppend) {
      answeredBeforeAppend = true;
      const answer = await rpc<{ ok: boolean }>('neo.question.answer', { questionId: 'race', answer: 'yes' });
      assert.equal(answer.ok, true, JSON.stringify(answer));
    }
    return Reflect.apply(call, gateway, args);
  }) as typeof call;
  try {
    const raced = await publish('race', 'race');
    observed.raced = raced;
    assert.equal(answeredBeforeAppend, true);
    assert.equal(raced.accepted, false);
    assert.equal(raced.reason, 'card_not_open');
    assert.match(raced.detail, /answered/);
  } finally {
    gateway.call = call;
  }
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
  for (const id of ['unknown', 'foreign']) await refuse(id, 'unknown_card');
  const standalone = await refuse('standalone', 'unknown_card');
  assert.match(standalone.reason, /standalone questions in the Inbox/);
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

  const source = crypto.randomUUID();
  const sent = await rpc<{ ok: boolean }>('neo.message.send', {
    sessionId: root, requestId: source, content: 'Please follow up.', replyTo: { kind: 'ask', id: 'parent' },
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const prompts = db.prepare('SELECT id FROM sdk_messages WHERE session_id = ? AND sdk_uuid = ?')
    .all(root, source) as { id: string }[];
  assert.equal(prompts.length, 1);
  await app.db.writeSDKMessage('updateMessageStatus', prompts.map(({ id }) => id), 'consumed');
  const cardReply = {
    askId: 'parent', questionId: 'second', sourceMessageIds: [source], mutationId: crypto.randomUUID(),
  };
  const notice = { requestId: 'notice', text: 'Following up.', cardReply };
  const initial = await invoke('neo.publication.publish', notice);
  assert.equal(initial.created, true);
  const combined = { ...notice, requestId: 'combined', card: { questionId: 'second' } };
  const updated = await invoke('neo.publication.publish', combined);
  assert.equal(updated.accepted, true);
  assert.equal(updated.publication.sequence, initial.publication.sequence);
  assert.deepEqual(updated.publication.card, { askId: 'parent', questionId: 'second' });
  assert.deepEqual(updated.publication.cardReply, cardReply);
  assert.equal((await rpc<{ ok: boolean }>('neo.question.answer', { questionId: 'second', answer: 'yes' })).ok, true);
  const combinedRetry = await invoke('neo.publication.publish', combined);
  assert.equal(combinedRetry.created, false);
  assert.deepEqual(combinedRetry.publication, updated.publication);
  const { card: _card, ...withoutCard } = combined;
  const changed = await invoke('neo.publication.publish', withoutCard);
  assert.equal(changed.accepted, false);
  assert.match(changed.reason, /^publication_conflict\b/);
  observed.combined = updated.publication;
  const revised = await invoke('neo.publication.publish', {
    ...notice, requestId: 'later-notice', text: 'The card was answered.',
  });
  assert.equal(revised.accepted, true);
  assert.equal(revised.publication.sequence, updated.publication.sequence);
  assert(revised.publication.revisions.some(({ revisionId }) => revisionId === updated.publication.revisionId));
  assert(revised.publication.revisions.every((revision) => !Object.hasOwn(revision, 'card')));
  const earlierRetry = await invoke('neo.publication.publish', combined);
  assert.equal(earlierRetry.created, false);
  assert.deepEqual(earlierRetry.publication, revised.publication);
  observed.revised = revised.publication;
  ask.run('amended-ask', root, null);
  question.run('amended', 'amended-ask', null, 'open', null);
  const amendment = crypto.randomUUID();
  const amended = await rpc<{ ok: boolean }>('neo.message.send', {
    sessionId: root, requestId: amendment, content: 'Use 70% instead.', replyTo: { kind: 'question', id: 'amended' },
  });
  assert.equal(amended.ok, true, JSON.stringify(amended));
  const stale = await publish('updated', 'amended', 'Updated, please sign.');
  observed.stale = stale;
  assert.equal(stale.accepted, false);
  assert.equal(stale.reason, 'card_stale');
  assert.match(stale.detail, /replaces: amended/);
  const replacement = await invoke('neo.question.ask', {
    askId: 'amended-ask', kind: 'choice', options: ['Sign the design'], text: 'Sign the design: notice at 70%?', replaces: 'amended',
    retireWhen: { pack: 'core', kind: 'evidence', params: { path: join(run, 'not-created') } },
  });
  observed.replacement = replacement;
  assert.equal(replacement.ok, true, JSON.stringify(replacement));
  const fresh = await publish('updated', replacement.question.id, 'Updated, please sign.');
  observed.fresh = fresh;
  assert.equal(fresh.accepted, true, JSON.stringify(fresh));
  assert.deepEqual(fresh.publication.card, { askId: 'amended-ask', questionId: replacement.question.id });
  process.stdout.write(`Verified 8 refusals, 3 conflicts, 3 identical retries and ${cards.length + 1} stored publications.\n`);
} finally {
  await transport.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(observed, null, 2));
}
