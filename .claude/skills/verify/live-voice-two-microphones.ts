process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { reserveNeoConversation } from '../../../packages/daemon/src/storage/repositories/neo-conversation-reservation.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const dir of ['workspace', 'bin', 'evidence']) mkdirSync(join(run, dir), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const network = globalThis.fetch;
globalThis.fetch = ((input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  assert(['127.0.0.1', 'localhost'].includes(url.hostname), 'external network disabled');
  return network(input, init);
}) as typeof fetch;

const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const sessionId = 'neo:10000000-0000-4000-8000-000000000001';
const clients: { hub: MessageHub; transport: WebSocketClientTransport; events: unknown[] }[] = [];
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const now = new Date().toISOString();
  await app.db.createSession({
    id: sessionId,
    title: 'Public two microphone fixture',
    workspacePath: join(run, 'workspace'),
    createdAt: now,
    lastActiveAt: now,
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  reserveNeoConversation(app.db.getDatabase(), sessionId.slice(4), Date.now());
  new NeoRepository(app.db.getDatabase()).reserveBinding({ sessionId, kind: 'neo', projectId: null });
  const mcp = createOperationMcpHandler(
    () => app.sessionManager.getOperationRegistry(),
    () => ({ sessionId, role: 'neo' })
  );
  for (let i = 0; i < 2; i++) {
    const hub = new MessageHub({ defaultSessionId: 'global' });
    const transport = new WebSocketClientTransport({
      createSocket: createLocalSocket,
      url: `ws://127.0.0.1:${app.server.port}/ws`,
      autoReconnect: false,
    });
    const events: unknown[] = [];
    hub.registerTransport(transport);
    hub.onEvent('neo.speech', (event) => events.push(event));
    await transport.initialize();
    clients.push({ hub, transport, events });
  }
  const invoke = <T>(index: number, name: string, input: unknown) =>
    clients[index].hub.request<T>('operation.invoke', { name, input });
  const wait = async (check: () => boolean, what: string) => {
    for (let i = 0; i < 500 && !check(); i++) await new Promise((done) => setTimeout(done, 20));
    assert(check(), what);
  };
  const stored = () => app.db.getSDKMessageRepo().getUserMessages(sessionId).length;
  type Sent = { ok: boolean; requestId?: string; messageId?: string; created?: boolean };
  const send = (index: number, requestId: string, content: string) =>
    invoke<Sent>(index, 'neo.message.send', { sessionId, requestId, content, inputMode: 'live_voice', speech: true });

  await invoke(0, 'neo.open', {});
  assert((await invoke<{ ok: boolean }>(0, 'neo.speech.listen', { sessionId, enabled: true })).ok);
  assert((await invoke<{ ok: boolean }>(1, 'neo.speech.listen', { sessionId, enabled: true })).ok);
  await new Promise((done) => setTimeout(done, 200));
  const stopsAfterJoin = clients.map((client) => client.events.length);

  const overlap = await Promise.all([
    send(0, '20000000-0000-4000-8000-000000000001', 'Check the build on the second branch.'),
    send(1, '20000000-0000-4000-8000-000000000002', 'check the build on the second branch'),
  ]);
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(stored(), 1, 'overlapping microphones stored one message');
  const afterOverlap = stored();
  const distinct = await send(1, '20000000-0000-4000-8000-000000000003', 'Yes.');
  await wait(() => stored() === 2, 'a different answer is stored');

  const reply = JSON.parse(
    (await mcp({ name: 'neo.speech.say', input: { requestId: 'reply', text: 'Public shared reply.' } }))
      .content[0].text
  );
  await wait(
    () => clients.every((client) => client.events.length === 1),
    'both clients receive the reply'
  );
  const received = clients.map((client) => client.events[0]);

  const evidence = { stopsAfterJoin, overlap, afterOverlap, distinct, storedAtEnd: stored(), reply, received };
  writeFileSync(join(run, 'evidence/live-voice-two-microphones.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
  assert.deepEqual(stopsAfterJoin, [0, 0]);
  assert.equal(overlap.filter((result) => result.ok && result.created).length, 1);
  const kept = overlap.find((result) => result.created)!;
  const dropped = overlap.find((result) => !result.created)!;
  assert(dropped.ok);
  assert.equal(dropped.messageId, kept.messageId);
  assert.notEqual(dropped.requestId, kept.requestId);
  assert.equal(afterOverlap, 1);
  assert(distinct.ok && distinct.created);
  assert.equal(stored(), 2);
  assert(reply.ok && reply.created);
  for (const event of received)
    assert.deepEqual(event, { type: 'say', id: reply.id, sessionId, text: 'Public shared reply.' });
  console.log('passed: one stored message for overlapping microphones, reply sent to both clients');
} finally {
  for (const client of clients) client.transport.close();
  await app.cleanup();
}
