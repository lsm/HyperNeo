import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoPublicationRepository } from '../../../packages/daemon/src/storage/repositories/neo-publication-repository.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createWebSocketHandlers } from '../../../packages/daemon/src/routes/setup-websocket.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'])
  assert.equal(process.env[key], undefined);
for (const dir of ['bin', 'evidence', 'workspace']) mkdirSync(join(run, dir), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });

const conversationId = '5c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5';
const root = `neo:${conversationId}`;
const human = '6d2e3f4a-5b6c-4d7e-8f90-a1b2c3d4e5f6';
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
const dist = resolve('packages/web/dist');
const front = Bun.serve({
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
const evidence: Record<string, unknown> = { ports: [app.server.port, front.port] };
try {
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  assert.notEqual(front.port, 8399);
  const now = new Date().toISOString();
  await app.db.createSession({
    id: root,
    title: 'Synthetic card reply in card',
    workspacePath: join(run, 'workspace'),
    createdAt: now,
    lastActiveAt: now,
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: {
      messageCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalCost: 0,
      toolCallCount: 0,
    },
  });
  new NeoRepository(app.db.getDatabase()).reserveBinding({
    sessionId: root,
    kind: 'neo',
    projectId: null,
  });
  app.db.updateGlobalSettings({ language: 'zh-Hans' });
  const store = new NeoAskTodoRepository(app.db.getDatabase());
  store.openMatter({
    id: 'release-v056',
    title: '发布 v0.56',
    request: 'Synthetic release',
    sessionId: root,
    projectId: null,
    originMessageId: null,
    createdAt: Date.now(),
  });
  const sent = await invokeOperation(
    app.sessionManager.getOperationRegistry(),
    'neo.message.send',
    {
      sessionId: root,
      requestId: human,
      content: '发布前要不要先跑一遍冒烟？',
      replyTo: { kind: 'ask', id: 'release-v056' },
    },
    { source: 'rpc', principal: 'local' }
  );
  assert.equal(sent.kind, 'completed');
  const ids = app.db
    .getDatabase()
    .prepare('SELECT id FROM sdk_messages WHERE session_id=? AND sdk_uuid=?')
    .all(root, human) as { id: string }[];
  await app.db.writeSDKMessage(
    'updateMessageStatus',
    ids.map((row) => row.id),
    'consumed'
  );
  const handler = createOperationMcpHandler(
    () => app.sessionManager.getOperationRegistry(),
    () => ({ sessionId: root, role: 'neo', consumedInputId: human })
  );
  const asked = await handler({
    name: 'neo.question.ask',
    input: {
      askId: 'release-v056',
      kind: 'choice',
      text: '要先跑冒烟再发吗？',
      options: ['先跑', '直接发'],
      retireWhen: { pack: 'core', kind: 'evidence', params: { path: join(run, 'not-created') } },
    },
  });
  assert(!asked.isError, JSON.stringify(asked));
  const question = JSON.parse(asked.content[0].text).question as { id: string };
  assert.deepEqual(store.getQuestion(question.id)?.replyTo, [human], 'question records its message');
  const [notice] = new NeoPublicationRepository(app.db.getDatabase()).list(conversationId)!;
  assert.equal(notice.cardReply?.questionId, question.id, 'daemon still writes the notice row');
  evidence.question = store.getQuestion(question.id);
  evidence.notice = notice;
  const paired = await invokeOperation(
    app.sessionManager.getOperationRegistry(),
    'device.pair.create',
    { kind: 'human', name: 'Synthetic card browser' },
    { source: 'rpc', principal: 'local' }
  );
  assert.equal(paired.kind, 'completed');
  const { code } = (paired as { value: { code: string } }).value;
  const child = Bun.spawn(
    [
      'node',
      '.claude/skills/verify/card-reply-in-card.mjs',
      String(front.port),
      run,
      `http://127.0.0.1:${app.server.port}`,
      code,
    ],
    { stdout: 'inherit', stderr: 'inherit', env: process.env }
  );
  assert.equal(await child.exited, 0, 'headless card reply journey');
  const answered = store.getQuestion(question.id);
  assert.equal(answered?.state, 'answered');
  evidence.answered = answered;
  evidence.verified = true;
  console.log(`PASS card reply in card; ${run}/evidence`);
} finally {
  front.stop(true);
  await app.cleanup();
  evidence.resourcesStopped = true;
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
}
