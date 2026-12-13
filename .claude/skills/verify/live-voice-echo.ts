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
    title: 'Public live voice echo fixture',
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
  const stored = () => app.db.getSDKMessageRepo().getUserMessages(sessionId).length;
  type Sent = { ok: boolean; requestId?: string; messageId?: string; created?: boolean };
  const send = (index: number, requestId: string, content: string) =>
    invoke<Sent>(index, 'neo.message.send', { sessionId, requestId, content, inputMode: 'live_voice', speech: true });

  await invoke(0, 'neo.open', {});
  assert((await invoke<{ ok: boolean }>(0, 'neo.speech.listen', { sessionId, enabled: true })).ok);
  assert((await invoke<{ ok: boolean }>(1, 'neo.speech.listen', { sessionId, enabled: true })).ok);
  const say = async (requestId: string, text: string) => {
    const reply = JSON.parse(
      (await mcp({ name: 'neo.speech.say', input: { requestId, text } })).content[0].text
    ) as { ok: boolean; id: string };
    assert(reply.ok, `say ${requestId}`);
    return reply.id;
  };
  const ack = (id: string, state: 'playing' | 'played') =>
    invoke(0, 'neo.speech.ack', { sessionId, id, state });

  const playing = await say('reply-1', 'The build passed. I merged the second branch.');
  await ack(playing, 'playing');
  const whilePlaying = await send(1, '30000000-0000-4000-8000-000000000001', 'The build passed.');
  const human = await send(1, '30000000-0000-4000-8000-000000000002', 'Stop and open the logs.');
  await ack(playing, 'played');
  const justEnded = await send(0, '30000000-0000-4000-8000-000000000003', 'I merged the second branch');
  await new Promise((done) => setTimeout(done, 2300));
  const later = await send(0, '30000000-0000-4000-8000-000000000004', 'The build passed.');
  await new Promise((done) => setTimeout(done, 300));

  const evidence = { whilePlaying, human, justEnded, later, storedAtEnd: stored() };
  writeFileSync(join(run, 'evidence/live-voice-echo.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
  assert(!whilePlaying.ok, 'echo of a playing reply is dropped');
  assert(human.ok && human.created, 'the human speaking over the reply is kept');
  assert(!justEnded.ok, 'echo heard just as the reply ended is dropped');
  assert(later.ok && later.created, 'the same words after the reply are kept');
  assert.equal(stored(), 2, 'only the human sentence and the later repeat are stored');
  console.log('passed: echoes of a playing reply dropped, human speech kept');
} finally {
  for (const client of clients) client.transport.close();
  await app.cleanup();
}
