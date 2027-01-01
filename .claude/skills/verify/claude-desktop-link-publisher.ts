import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { renderRemoteAddress } from '../../../packages/daemon/src/lib/mailbox/address.ts';
import { NEO_DRIVER_REFRESH } from '../../../packages/daemon/src/lib/neo/driver-refresh.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { remoteDaemons } from '../../../packages/daemon/src/lib/remote-daemons/registry.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';

const run = process.argv.at(-1)!;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const input = JSON.parse(await new Response(Bun.stdin).text());
const app = await createDaemonApp({
  config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true },
  verbose: false,
});
try {
  assert.notEqual(app.server.port, 8399);
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const registry = app.sessionManager.getOperationRegistry();
  const caller = { source: 'rpc' as const, principal: 'local' };
  const attach = await invokeOperation(registry, 'daemon.attach', {
    daemonId: 'worker-owner', url: input.url, code: input.code,
  }, caller);
  assert(attach.kind === 'completed');
  assert.equal((attach.value as { kind: string }).kind, 'attached');
  const open = await invokeOperation(registry, 'neo.open', {}, caller);
  assert(open.kind === 'completed');
  const sessionId = (open.value as { sessionId: string }).sessionId;
  const askId = crypto.randomUUID();
  const store = new NeoAskTodoRepository(app.db.getDatabase());
  store.openMatter({
    id: askId, sessionId, projectId: null, originMessageId: null,
    title: 'Attached worker', request: 'Follow a worker on the paired daemon', createdAt: Date.now(),
  });
  const mcp = createOperationMcpHandler(() => registry, () => ({ sessionId, role: 'neo' }));
  const reply = await mcp({ name: 'neo.question.ask', input: {
    askId, kind: 'choice', options: ['Continue the review'], text: 'What should the worker do?',
    sourceSession: { ...input.ref, daemon: 'worker-owner' },
    retireWhen: { pack: 'core', kind: 'evidence', params: { path: join(run, 'not-created') } },
  } });
  assert(!reply.isError, JSON.stringify(reply));
  const saved = JSON.parse(reply.content[0].text);
  assert(saved.ok && saved.question.sourceSession.link === null, JSON.stringify(saved));
  store.askQuestion(crypto.randomUUID(), askId, {
    kind: 'reply', text: 'An old card left open',
    sourceSession: { ...saved.question.sourceSession, id: input.oldCard.id },
  }, Date.now() - 120 * 60_000);
  const published = await mcp({ name: 'neo.publication.publish', input: {
    requestId: crypto.randomUUID(), text: 'Follow another paired worker',
    session: renderRemoteAddress({
      kind: 'remote-session', daemonId: 'worker-owner', sessionId: `claude-desktop:${input.publication.id}`,
    }),
  } });
  assert(!published.isError, JSON.stringify(published));
  assert.equal(JSON.parse(published.content[0].text).accepted, true, published.content[0].text);
  const job = app.jobQueue.enqueue({ queue: NEO_DRIVER_REFRESH, payload: { scope: 'neo' } });
  const deadline = AbortSignal.timeout(15_000);
  for (;;) {
    const status = app.jobQueue.getJob(job.id)?.status;
    if (status === 'completed') break;
    assert(status === 'pending' || status === 'processing', `Driver refresh ended with ${status}`);
    await delay(100, undefined, { signal: deadline });
  }
  console.log('Paired publisher opened a linked card, published a worker link, and completed driver refresh.');
} finally {
  try {
    await remoteDaemons.detach('worker-owner');
  } finally {
    await app.cleanup();
  }
}
