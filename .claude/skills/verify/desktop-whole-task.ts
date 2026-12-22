import { fixtureEndpoint } from '../../../packages/daemon/tests/unit/1-core/desktop/fixture-endpoint.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { dispatchAuditedDesktopCall } from '../../../packages/daemon/src/lib/desktop/call-audit.ts';
import * as optIn from '../../../packages/daemon/src/lib/desktop/opt-in.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { verifyAnsweredCardsWeb } from './answered-card-records-web.ts';

const run = resolve(process.argv.at(-1)!);
const before = process.argv.includes('--before');
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY'])
  assert(!process.env[name]);
assert(!existsSync(data));
mkdirSync(join(run, 'evidence'));
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });

const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(data, 'daemon.db') }),
    disableWorktrees: true,
  },
  verbose: false,
});
const sessionId = `neo:${crypto.randomUUID()}`;
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  createSocket: createLocalSocket,
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
});
hub.registerTransport(transport);
const mcp = createOperationMcpHandler(
  () => app.sessionManager.getOperationRegistry(),
  () => ({ role: 'neo', sessionId })
);
const sites = ['https://shop.example'];
const draft = {
  title: 'Order printer paper',
  request: 'Order a box of printer paper?',
  sourcePlan: null,
  desktopApps: ['com.apple.Safari'],
  desktopSites: sites,
};
const results: Record<string, unknown> = {};
const requests: Record<string, unknown>[] = [];
const host = createServer((socket) => {
  let line = '';
  socket.on('data', (chunk) => {
    line += chunk;
    if (!line.includes('\n')) return;
    const request = JSON.parse(line);
    if (request.action === 'build') {
      const result = { version: '1', commit: '0'.repeat(40), features: ['taskGrant'] };
      socket.end(JSON.stringify({ ok: true, result }) + '\n');
      return;
    }
    requests.push(request);
    const result = {
      call_id: request.callId,
      bundle_id: 'com.apple.Safari',
      class: 'pointer',
      decision: 'allowed',
      reason: null,
      dispatched: true,
    };
    socket.end(JSON.stringify({ ok: true, result }) + '\n');
  });
});
try {
  await transport.initialize();
  const reply = await mcp({ name: 'neo.matter.propose', input: draft });
  const opened = JSON.parse((reply.content[0] as { text: string }).text);
  assert(!reply.isError && opened.ok, JSON.stringify(opened));
  const questionId: string = opened.proposal.questionId;
  writeFileSync(join(run, 'browser-card.json'), JSON.stringify({ questionId, before }));
  const pairing = await hub.request<{ ok: boolean; code: string }>('operation.invoke', {
    name: 'device.pair.create',
    input: { kind: 'human', name: 'Synthetic whole task browser' },
  });
  assert(pairing.ok);
  await verifyAnsweredCardsWeb(app, run, 'en', 'standalone', pairing.code, 'desktop-whole-task-web.mjs');

  const db = app.db.getDatabase();
  const store = new NeoAskTodoRepository(db);
  assert.equal(store.getQuestion(questionId)?.state, 'answered', 'the browser pressed yes');
  const matterId = store.matterProposals.getMatterProposal(questionId)?.matterId;
  assert(matterId, 'yes opened a matter');
  const apps = store.getMatter(matterId)!.desktopApps!;
  results.matterApps = apps;
  assert.deepEqual(apps.map((app) => app.inputs), [before ? undefined : 'task'], JSON.stringify(apps));
  console.log(`matter apps: ${JSON.stringify(apps)}`);

  const todo = store.addTodo(
    'whole-task-todo',
    matterId,
    {
      title: 'Order the paper',
      doneWhen: 'Ordered',
      check: null,
      instruction: null,
      named: { desktopControl: true },
      approvedAt: Date.now(),
      desktopScope: [{ bundleId: 'com.apple.Safari', name: 'Safari' }],
    },
    Date.now()
  );
  new NeoTodoSessionRepository(db).bind(todo.id, { adapter: 'hyperneo', id: 'worker-a' }, Date.now());
  const row = optIn.readDesktopTodos(db, 'worker-a').find((entry) => entry.id === todo.id);
  assert(row, 'the worker reads its todo');
  mkdirSync(join(data, 'desktop'), { recursive: true });
  host.listen(fixtureEndpoint(data));
  await once(host, 'listening');
  await dispatchAuditedDesktopCall(
    data,
    {
      worker: 'worker-a',
      workDir: run,
      apps: ['com.apple.Safari'],
      todo: todo.id,
      todos: [todo.id],
      tool: 'click',
      arguments: { pid: 1, window_id: 1, x: 10, y: 10 },
      taskGrant: 'desktopRowTaskGrant' in optIn ? optIn.desktopRowTaskGrant(row) : undefined,
    },
    () => {}
  );
  results.hostRequest = requests[0];
  console.log(`taskGrant sent to the host: ${JSON.stringify(requests[0]?.taskGrant ?? null)}`);
  if (before) assert.equal(requests[0]?.taskGrant, undefined);
  else assert.deepEqual(requests[0]?.taskGrant, { 'com.apple.Safari': sites });
  console.log(`PASS desktop whole task ${before ? 'before' : 'after'}: card choice, stored scope and host grant`);
} finally {
  try {
    host.close();
    await transport.close();
    hub.cleanup();
    await app.cleanup();
  } finally {
    writeFileSync(join(run, 'evidence/desktop-whole-task.json'), JSON.stringify(results, null, 2));
  }
}
