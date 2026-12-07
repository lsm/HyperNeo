import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import type { NeoSnapshot } from '../../../packages/shared/src/types/neo-snapshot.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { DevicePairingRepository } from '../../../packages/daemon/src/storage/repositories/device-pairing-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoPublicationRepository } from '../../../packages/daemon/src/storage/repositories/neo-publication-repository.ts';

const run = resolve(process.argv.at(-1)!);
const language = process.argv[2] === '--web' ? process.argv[3] : undefined;
assert(language === undefined || language === 'en' || language === 'zh-Hans');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'));
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
chmodSync(join(run, "bin/gh"), 0o755);

const root = 'neo:10000000-0000-4000-8000-000000000002';
const other = 'neo:10000000-0000-4000-8000-000000000003';
const app = await createDaemonApp({
  config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true, disableGoalProcessing: true },
  verbose: false,
});
const raw = app.db.getDatabase();
const transports: WebSocketClientTransport[] = [];
async function connect(kind?: 'human' | 'relay') {
  const repo = new DevicePairingRepository(raw);
  const credential = kind
    ? repo.redeem(repo.createCode(kind, null, true, Date.now()).code, 'Synthetic device', Date.now())?.credential
    : undefined;
  assert.equal(!!credential, !!kind);
  const transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
    createSocket: (url) => credential
      ? new WebSocket(url, { headers: { authorization: `Bearer ${credential}` } })
      : createLocalSocket(url),
  });
  const hub = new MessageHub({ defaultSessionId: 'global' });
  transports.push(transport);
  hub.registerTransport(transport);
  await transport.initialize();
  return <T>(name: string, input = {}) => hub.request<T>('operation.invoke', { name, input });
}

try {
  assert.notEqual(app.server.port, 8399);
  await app.jobProcessor.stop();
  if (language) await app.db.updateGlobalSettings({ language });
  const chinese = language === 'zh-Hans';
  const now = new Date().toISOString();
  await app.db.createSession({
    id: root, title: 'Synthetic Neo', workspacePath: run, createdAt: now, lastActiveAt: now,
    status: 'active', config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  const neo = new NeoRepository(raw);
  neo.reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const ask = raw.prepare(`INSERT INTO neo_matters (id, session_id, parent_id, title, request, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, '', ?, ?, ?)`);
  ask.run('parent', root, null, 'Old parent', 'done', 0, 0);
  ask.run('root', root, null, 'Root ask', 'open', 1, 1);
  ask.run('child', other, 'parent', 'Child ask', 'open', 2, 2);
  ask.run('goal', root, null, 'Reused goal ask', 'open', 3, 3);
  ask.run('worker', 'worker:synthetic', null, 'Worker ask', 'open', 4, 4);
  raw.prepare(`INSERT INTO neo_goals (id, owner_session_id, title, created_at, updated_at)
    VALUES ('goal-fixture', ?, 'Synthetic goal', 1, 1)`).run(root);
  raw.exec("UPDATE neo_matters SET goal_id = 'goal-fixture' WHERE id = 'goal'");
  ask.run('other', other, null, 'Other Neo ask', 'open', 4, 4);
  ask.run('other-child', root, 'other', 'Other Neo child ask', 'open', 4, 4);
  for (let i = 0; i < 25; i++) ask.run(`closed-${i}`, root, null, 'Old ask', 'done', i + 5, i + 5);
  const question = raw.prepare(`INSERT INTO neo_questions (id, matter_id, text, kind, created_at)
      VALUES (?, ?, ?, ?, 1)`);
  question.run('A', 'root', chinese ? '可以继续吗？' : 'Proceed?', 'yesno');
  question.run('B', 'child', chinese ? '继续子任务吗？' : 'Proceed with the child?', 'yesno');
  question.run('C', 'goal', chinese ? '目标要用什么？' : 'What should the goal use?', 'reply');
  question.run('worker-card', 'worker', 'Worker card?', 'yesno');
  if (language) raw.prepare("UPDATE neo_questions SET created_at = ? WHERE id = 'worker-card'").run(Date.now() - 60_000);
  question.run('D', 'other-child', 'Other conversation?', 'yesno');
  question.run('agent', 'root', 'Resolved by Neo?', 'yesno');
  raw.exec(`UPDATE neo_questions SET state = 'retired', answer = '"yes"', answered_at = 1 WHERE id = 'agent'`);

  const mcp = createOperationMcpHandler(
    () => app.sessionManager.getOperationRegistry(),
    () => ({ sessionId: root, role: 'neo' })
  );
  const readMcp = async (): Promise<NeoSnapshot> => {
    const result = await mcp({ name: 'neo.snapshot', input: {} });
    assert.equal(result.isError ?? false, false);
    const block = result.content[0];
    assert(block.type === 'text');
    return JSON.parse(block.text) as NeoSnapshot;
  };
  assert.equal(neo.readConversationId(), null);
  const legacy = await readMcp();
  assert.equal(legacy.ok, true);
  assert.equal(neo.readConversationId(), null, 'MCP must not reserve the conversation row');
  const membershipIds = ['root', 'child', 'goal', 'worker', 'other', 'other-child'];
  const membership = (view: NeoSnapshot) =>
    Object.fromEntries(view.todoAsks!.map(({ ask, inConversation }) => [ask.id, inConversation]));
  const expectedFlags = [true, true, true, true, false, false];
  const legacyFlags = membership(legacy);
  assert.deepEqual(membershipIds.map((id) => legacyFlags[id]), expectedFlags, 'MCP membership before the first RPC');

  const local = await connect();
  const human = await connect('human');
  const relay = await connect('relay');
  const web = async (phase: 'answers' | 'recent') => {
    if (!language) return;
    const pair = await local<{ ok: boolean; codeId: string; code: string; approval: string }>(
      'device.pair.create', { kind: 'human', name: 'Synthetic answer timeline browser' }
    );
    assert.equal(pair.ok, true);
    if (pair.approval === 'pending') {
      const approval = await human<{ ok: boolean }>('device.pair.approve', { codeId: pair.codeId });
      assert.equal(approval.ok, true);
    }
    const { verifyAnsweredCardsWeb } = await import('./answered-card-records-web.ts');
    await verifyAnsweredCardsWeb(app, run, language, phase, pair.code);
  };
  const read = () => local<NeoSnapshot>('neo.snapshot');
  const before = await read();
  assert.equal(before.ok, true);
  assert(!before.todoAsks?.some(({ ask }) => ask.id === 'parent'));
  const button = async (questionId: string) => {
    const answer = await local<{ ok: boolean }>('neo.question.answer', { questionId, answer: 'yes' });
    assert.equal(answer.ok, true, JSON.stringify(answer));
  };
  const chat = async (content: string, questionId?: string) => {
    const requestId = crypto.randomUUID();
    const message = await local<{ ok: boolean }>('neo.message.send', {
      sessionId: root, requestId, content,
      ...(questionId ? { replyTo: { kind: 'question', id: questionId } } : {}),
    });
    assert.equal(message.ok, true, JSON.stringify(message));
    return requestId;
  };
  await button('A');
  const between = await chat(chinese ? '用示例来试试。' : 'Let’s try the sample.');
  if (language) {
    const publicationId = crypto.randomUUID();
    const published = new NeoPublicationRepository(raw).append({
      conversationId: root.slice(4), publicationId, shortText: 'I replied · View card',
      fullText: 'I replied · View card', links: [],
      cardReply: { sourceMessageIds: [between], askId: 'goal', questionId: 'C', mutationId: publicationId },
      askOrigin: { sessionId: root, messageId: between },
    });
    assert(published.accepted, JSON.stringify(published));
  }
  await button('B');
  const reply = chinese ? '用这个示例。' : 'Use the sample.';
  const messageId = await chat(reply, 'C');
  const recorded = await mcp({ name: 'neo.question.recordReply', input: { questionId: 'C', messageId } });
  assert.equal(recorded.isError ?? false, false);
  const receipt = recorded.content[0];
  assert(receipt.type === 'text');
  assert.deepEqual(JSON.parse(receipt.text), { ok: true, answer: reply, words: reply });
  await button('D');

  const view = await read();
  assert(view.answeredCards, 'Human RPC must include answeredCards');
  assert.deepEqual(view.answeredCards.map(({ questionId, answeredBy }) => [questionId, answeredBy]),
    [['A', 'button'], ['B', 'button'], ['C', 'chat']]);
  assert.equal(view.answeredCards[2]?.picked[0]?.value, reply);
  const flags = membership(before);
  assert.deepEqual(membershipIds.map((id) => flags[id]), expectedFlags);
  assert(!view.todoAsks?.some((entry) => entry.questions.some(({ id }) => ['A', 'B', 'C'].includes(id))));
  assert.deepEqual((await local<NeoSnapshot>('neo.open')).answeredCards, view.answeredCards);
  const gateway = app.db.gateway;
  const savedRun = gateway.run;
  const runGateway = gateway.run.bind(gateway);
  const sharedReads: number[] = [];
  let reads = 0;
  gateway.run = (op, args) => {
    if (op.name === 'neo.todoReads' && (args as { method?: string }).method === 'snapshot') reads++;
    return runGateway(op, args);
  };
  try {
    for (const clients of [[human, relay], [relay, human]]) {
      reads = 0;
      const responses = await Promise.all(clients.map((client) => client<NeoSnapshot>('neo.snapshot')));
      assert.equal(reads, 1, 'Human and relay must share the repository read');
      sharedReads.push(reads);
      assert.deepEqual(responses[clients.indexOf(human)]?.answeredCards, view.answeredCards);
      assert(!('answeredCards' in responses[clients.indexOf(relay)]!));
    }
  } finally {
    gateway.run = savedRun;
  }
  assert(!('answeredCards' in await readMcp()));
  await web('answers');

  raw.prepare(`INSERT INTO neo_todos (id, matter_id, position, title, done_when, created_at, updated_at)
    VALUES ('old-todo', 'parent', 0, 'Build sample', 'Observed', 1, 1)`).run();
  raw.exec(`INSERT INTO neo_questions (id, matter_id, text, kind, todos, state, answer, answered_at, answered_by, created_at)
    VALUES ('legacy-start', 'parent', 'Which steps?', 'start', '["old-todo"]', 'answered', '["old-todo"]', 1, 'button', 1)`);
  const start = (await read()).answeredCards?.find(({ questionId }) => questionId === 'legacy-start');
  assert.equal(start?.kind, 'start');
  assert.deepEqual(start.picked, [{ value: 'Build sample' }]);

  const { fitNeoAnsweredCard } = await import('../../../packages/daemon/src/lib/neo/answered-cards.ts');
  const { NEO_RECENT_ANSWERS } = await import('../../../packages/daemon/src/storage/repositories/neo-answered-card-read.ts');
  const last = view.answeredCards[2]!;
  const longCode = { code: 'question.sample', params: { value: '\u957f'.repeat(1024) } };
  const longPicks = Array.from({ length: 5 }, (_, index) => `${index}${'\u9009'.repeat(79)}`);
  const text = '\u95ee'.repeat(120);
  const fitted = fitNeoAnsweredCard({ ...last, kind: 'choice', text, textCodes: [longCode],
    picked: longPicks.map((value, index) => ({ value, index: index + 1, code: longCode })) });
  const fitBytes = Buffer.byteLength(JSON.stringify(fitted));
  assert(fitBytes <= 1024);
  assert.equal(fitted.questionId, last.questionId);
  assert.equal(fitted.askId, last.askId);
  assert.equal(fitted.picked.length + fitted.more, 5);
  assert.equal(fitted.picked[0]?.value, longPicks[0]);
  assert.equal(fitted.textCodes, undefined);
  assert(!fitted.picked.some(({ code }) => code));

  const seed = raw.prepare(`INSERT INTO neo_questions
    (id, matter_id, text, kind, options, state, answer, answered_at, answered_by, created_at)
    VALUES (?, 'parent', ?, 'choice', ?, 'answered', ?, ?, 'button', 1)`);
  const conversationId = root.slice(4);
  raw.transaction(() => {
    for (let i = 0; i < 10000; i++) seed.run(`old-${i}`, 'History', '["Old"]', '["Old"]', 1);
    for (let i = 0; i < 31; i++) {
      const id = `recent-${String(i).padStart(2, '0')}`;
      seed.run(id, text, JSON.stringify(longPicks), JSON.stringify(longPicks), last.answeredAt + Math.max(i, 1));
    }
    if (language) {
      const createdAt = new Date(last.answeredAt + 10).toISOString();
      const insertAsk = raw.prepare(`INSERT INTO neo_conversation_asks
        (conversation_id, request_id, payload_json, created_at) VALUES (?, ?, ?, ?)`);
      const insertPublication = raw.prepare(`INSERT INTO neo_publications
        (conversation_id, publication_id, payload_json, created_at) VALUES (?, ?, ?, ?)`);
      for (let index = 1; index <= 55; index++) {
        const requestId = crypto.randomUUID();
        const publicationId = crypto.randomUUID();
        insertAsk.run(conversationId, requestId, JSON.stringify({
          conversationId, requestId, askOrigin: { sessionId: root, messageId: requestId },
          content: [{ type: 'text', text: `Message ${index}` }],
        }), createdAt);
        insertPublication.run(conversationId, publicationId, JSON.stringify({
          conversationId, publicationId, shortText: `Reply ${index}`, fullText: `Reply ${index}`, links: [],
        }), createdAt);
      }
    }
  }, 'immediate')();
  const plan = raw.prepare(`EXPLAIN QUERY PLAN ${NEO_RECENT_ANSWERS}`).all(root) as { detail: string }[];
  assert(plan.some(({ detail }) => detail.includes('idx_neo_questions_recent_answers')));
  assert(!plan.some(({ detail }) => /^SCAN q$|TEMP B-TREE/.test(detail)));

  const recent = (await read()).answeredCards!;
  const expected = Array.from({ length: 30 }, (_, index) => `recent-${String(index + 1).padStart(2, '0')}`);
  assert.deepEqual(recent.map(({ questionId }) => questionId), expected);
  assert.deepEqual((await read()).answeredCards, recent);
  const totalBytes = Buffer.byteLength(JSON.stringify(recent));
  assert(totalBytes <= 32 * 1024);
  for (const card of recent) {
    assert(Buffer.byteLength(JSON.stringify(card)) <= 1024);
    assert.equal(card.picked.length + card.more, 5);
  }
  if (language) {
    const cursor = { conversationId, after: 0, before: Number.MAX_SAFE_INTEGER, limit: 50 };
    const messages = await human<{ items: { content: unknown }[] }>('neo.conversation.asks.read', cursor);
    const publications = await human<{ items: { shortText: string }[] }>('neo.publication.read', cursor);
    assert.equal(messages.items.length, 50);
    assert.deepEqual(messages.items.at(-1)?.content, [{ type: 'text', text: 'Message 55' }]);
    assert.equal(publications.items.length, 50);
    assert.equal(publications.items.at(-1)?.shortText, 'Reply 55');
    await web('recent');
  }
  console.log(`Indexed 10,000 historical answers. Recent count: ${recent.length}. Total bytes: ${totalBytes}. Coded fixture bytes: ${fitBytes}.`);
  console.log('Observed 3 records: two button answers and one quoted chat reply');
  console.log('Verified 6 membership flags through RPC and headless MCP, 2 shared RPC caller orders, and MCP omission');
  writeFileSync(join(run, 'evidence/answered-card-records.json'), JSON.stringify({ port: app.server.port, answeredCards: view.answeredCards, flags, legacyFlags, sharedReads, recentIds: expected, totalBytes, fitBytes, plan }, null, 2));
} finally {
  for (const transport of transports) await transport.close();
  await app.cleanup();
}
console.log('Proof exit: 0');
