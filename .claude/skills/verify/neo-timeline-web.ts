import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { createWebSocketHandlers } from '../../../packages/daemon/src/routes/setup-websocket.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoPublicationRepository } from '../../../packages/daemon/src/storage/repositories/neo-publication-repository.ts';

const run = resolve(process.argv.at(-1)!);
const flags = process.argv.slice(2, -1);
const flag = (name: string, fallback: string) => flags[flags.indexOf(name) + 1] ?? fallback;
const phase = flag('--phase', 'after');
assert(phase === 'before' || phase === 'after');
const dist = resolve(flag('--dist', 'packages/web/dist'));
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'));
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o755);

const root = 'neo:10000000-0000-4000-8000-000000000002';
const conversationId = root.slice(4);
const base = Date.now() - 3_600_000;
const seeding = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
try {
  await seeding.jobProcessor.stop();
  const created = new Date().toISOString();
  await seeding.db.createSession({
    id: root, title: 'Synthetic Neo', workspacePath: run, createdAt: created, lastActiveAt: created,
    status: 'active', config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  new NeoRepository(seeding.db.getDatabase()).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const wakeId = crypto.randomUUID();
  const wakeAt = base + 30 * 20_000 + 12_000;
  await seeding.db.writeSDKMessage('saveSDKMessage', root, {
    type: 'user', uuid: wakeId, session_id: root, parent_tool_use_id: null,
    message: { role: 'user', content: 'Scheduled check-in' },
  } as never);
  seeding.db.getDatabase().prepare(
    'INSERT INTO session_schedule_wakes (session_id, message_id, metadata_json, fired_at) VALUES (?, ?, ?, ?)'
  ).run(root, wakeId, JSON.stringify({ scheduleId: 'synthetic-schedule', sourceKind: 'schedule', sourceId: 'synthetic-schedule', title: 'Morning check-in' }), wakeAt);
  const noticeAt = base + 40 * 20_000 + 14_000;
  await seeding.db.writeSDKMessage('saveSDKMessage', root, {
    type: 'system', subtype: 'session_notices', uuid: crypto.randomUUID(), session_id: root,
    content: 'Synthetic worker needs you',
    group: {
      id: 'synthetic-group', at: noticeAt, line: 'Synthetic worker needs you', lineCodes: [],
      notices: [{ key: 'synthetic-notice', ref: { adapter: 'codex', id: 'synthetic-1' }, title: 'Synthetic worker', kind: 'needs_you', at: noticeAt }],
    },
  } as never);
} finally {
  await seeding.cleanup();
}
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
const raw = app.db.getDatabase();
const transports: WebSocketClientTransport[] = [];
let front: ReturnType<typeof Bun.serve> | undefined;
try {
  assert.notEqual(app.server.port, 8399);
  await app.jobProcessor.stop();
  await app.db.updateGlobalSettings({ language: 'en' });
  const matter = raw.prepare(`INSERT INTO neo_matters (id, session_id, parent_id, title, request, status, created_at, updated_at)
      VALUES (?, ?, NULL, ?, '', 'open', ?, ?)`);
  matter.run('root', root, 'Root ask', 1, 1);
  matter.run('worker', 'worker:synthetic', 'Worker ask', 2, 2);
  const question = raw.prepare(`INSERT INTO neo_questions (id, matter_id, text, kind, created_at) VALUES (?, ?, ?, ?, ?)`);
  const answered = Array.from({ length: 12 }, (_, index) => `M${String(index + 1).padStart(2, '0')}`);
  for (const id of ['A', 'C', ...answered])
    question.run(id, 'root', `Proceed with ${id}?`, 'yesno', Date.now() - 7_200_000);
  question.run('open-card', 'worker', 'Still waiting on you?', 'yesno', Date.now() - 60_000);

  const connect = async () => {
    const transport = new WebSocketClientTransport({
      url: `ws://127.0.0.1:${app.server.port}/ws`,
      autoReconnect: false,
      createSocket: (url) => createLocalSocket(url),
    });
    const hub = new MessageHub({ defaultSessionId: 'global' });
    transports.push(transport);
    hub.registerTransport(transport);
    await transport.initialize();
    return <T>(name: string, input = {}) => hub.request<T>('operation.invoke', { name, input });
  };
  const local = await connect();
  const answer = async (questionId: string) =>
    assert.equal((await local<{ ok: boolean }>('neo.question.answer', { questionId, answer: 'yes' })).ok, true);
  for (const id of ['A', ...answered]) await answer(id);
  const send = async (content: string, questionId?: string) => {
    const requestId = crypto.randomUUID();
    const sent = await local<{ ok: boolean }>('neo.message.send', {
      sessionId: root, requestId, content,
      ...(questionId ? { replyTo: { kind: 'question', id: questionId } } : {}),
    });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    return requestId;
  };
  const insertAsk = raw.prepare(`INSERT INTO neo_conversation_asks (conversation_id, request_id, payload_json, created_at) VALUES (?, ?, ?, ?)`);
  const insertPublication = raw.prepare(`INSERT INTO neo_publications (conversation_id, publication_id, payload_json, created_at) VALUES (?, ?, ?, ?)`);
  raw.transaction(() => {
    for (let index = 1; index <= 55; index++) {
      const requestId = crypto.randomUUID();
      const publicationId = crypto.randomUUID();
      const askedAt = new Date(base + index * 20_000).toISOString();
      const repliedAt = new Date(base + index * 20_000 + 5_000).toISOString();
      insertAsk.run(conversationId, requestId, JSON.stringify({
        conversationId, requestId, askOrigin: { sessionId: root, messageId: requestId },
        content: [{ type: 'text', text: `Message ${index}` }],
      }), askedAt);
      insertPublication.run(conversationId, publicationId, JSON.stringify({
        conversationId, publicationId, shortText: `Reply ${index}`, fullText: `Reply ${index}`, links: [],
        askOrigin: { sessionId: root, messageId: requestId },
      }), repliedAt);
    }
    answered.forEach((id, index) =>
      raw.prepare('UPDATE neo_questions SET answered_at = ? WHERE id = ?').run(base + (index * 4 + 2) * 20_000 + 9_000, id));
  }, 'immediate')();
  await answer('C');
  const reply = await send('Use the sample.');
  const publicationId = crypto.randomUUID();
  const card = new NeoPublicationRepository(raw).append({
    conversationId, publicationId, shortText: 'I replied · View card', fullText: 'I replied · View card', links: [],
    cardReply: { sourceMessageIds: [reply], askId: 'root', questionId: 'C', mutationId: publicationId },
    askOrigin: { sessionId: root, messageId: reply },
  });
  assert(card.accepted, JSON.stringify(card));

  const snapshot = await local<{ wakes?: unknown[]; sessionNoticeGroups?: unknown[] }>('neo.snapshot', { answers: false });
  console.log(`snapshot wakes ${snapshot.wakes?.length} notice groups ${snapshot.sessionNoticeGroups?.length}`);
  assert((snapshot.wakes?.length ?? 0) > 0, 'snapshot carries the wake');
  assert((snapshot.sessionNoticeGroups?.length ?? 0) > 0, 'snapshot carries the notice group');
  const pair = await local<{ ok: boolean; codeId: string; code: string; approval: string }>(
    'device.pair.create', { kind: 'human', name: 'Synthetic timeline browser' });
  assert.equal(pair.ok, true);
  assert.notEqual(pair.approval, 'pending');
  front = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request, server) {
      const refusal = await app.guardRequest(request);
      if (refusal) return refusal;
      const path = new URL(request.url).pathname;
      if (path === '/ws') {
        const device = await app.authenticateUpgrade(request, '127.0.0.1');
        if (!device) return new Response('Unauthorized', { status: 401 });
        if (server.upgrade(request, { data: { connectionSessionId: 'global', device } })) return;
        return new Response('Upgrade failed', { status: 500 });
      }
      const file = Bun.file(join(dist, path === '/neo' ? 'neo/index.html' : path));
      return (await file.exists()) ? new Response(file) : new Response('Not found', { status: 404 });
    },
    websocket: createWebSocketHandlers(app.transport, app.sessionManager),
  });
  assert.notEqual(front.port, 8399);
  const child = Bun.spawn(
    ['node', join(import.meta.dir, 'neo-timeline-web.mjs'), String(front.port), String(app.server.port), run, phase],
    { stdin: new Blob([pair.code]), stdout: 'inherit', stderr: 'inherit' }
  );
  assert.equal(await child.exited, 0, `${phase} browser journey`);

  const samples: number[] = [];
  const timeline = (cursor?: string) =>
    local<{ rows: unknown[]; firstCursor: string | null }>('neo.conversation.timeline.read', {
      conversationId, direction: 'older', limit: 50, ...(cursor ? { cursor } : {}) });
  for (let index = 0; index < 220; index++) {
    const started = performance.now();
    await timeline();
    if (index >= 20) samples.push(performance.now() - started);
  }
  samples.sort((a, b) => a - b);
  const p95 = samples[Math.ceil(0.95 * samples.length) - 1]!;
  writeFileSync(join(run, 'evidence/timeline-rpc-p95.json'), JSON.stringify({ samples: samples.length, p95Ms: p95 }, null, 2));
  console.log(`timeline RPC p95 over ${samples.length} samples: ${p95.toFixed(2)} ms`);
  assert(p95 <= 20, `p95 ${p95} ms exceeds 20 ms`);
} finally {
  front?.stop(true);
  for (const transport of transports) await transport.close();
  await app.cleanup();
}
console.log('Proof exit: 0');
