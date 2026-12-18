import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { ExternalEventService } from '../../../packages/daemon/src/lib/external-events/external-event-service.ts';
import {
  mailSessionEvent,
  sessionEventMessageUuid,
  sessionEventSubmission,
  sessionEventText,
} from '../../../packages/daemon/src/lib/external-events/session-event-delivery.ts';
import {
  SESSION_EVENT_SCOPE,
  SessionExternalEventStore,
  ingestSessionEvent,
} from '../../../packages/daemon/src/lib/external-events/session-external-event-store.ts';
import { parseMailboxEntry } from '../../../packages/daemon/src/lib/mailbox/entry.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { DbGateway } from '../../../packages/daemon/src/storage/db-gateway/db-gateway.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.HYPERNEO_SPACE, 'off');
for (const name of ['workspace', 'evidence']) mkdirSync(join(run, name), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
globalThis.fetch = (() => {
  throw new Error('External HTTP is disabled');
}) as typeof fetch;

const config = {
  ...getConfig({
    port: 0,
    host: '127.0.0.1',
    dbPath: join(run, 'data/daemon.db'),
    workspaceRoot: join(run, 'workspace'),
  }),
  disableWorktrees: true,
  disableGoalProcessing: true,
};
const queued = Promise.withResolvers<void>();
const runOp = DbGateway.prototype.run;
DbGateway.prototype.run = new Proxy(runOp, {
  apply(target, receiver, args) {
    const result = Reflect.apply(target, receiver, args);
    if (args[0].name === 'neo.attention.commitRound' && args[1].plan.message)
      void result.then(() => queued.resolve(), queued.reject);
    return result;
  },
});
const app = await createDaemonApp({ config, verbose: false });
const port = app.server.port;
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${port}/ws`,
  autoReconnect: false,
  createSocket: (url) => createLocalSocket(url),
});
hub.registerTransport(transport);
const realNow = Date.now;
const evidence: Record<string, unknown> = { port, pass: false };
try {
  assert(port && port !== 8399);
  await app.jobProcessor.stop();
  await transport.initialize();
  const create = () =>
    hub.request<{ sessionId: string }>('session.create', {
      workspacePath: join(run, 'workspace'),
      config: { provider: 'anthropic', model: 'sonnet', thinkingLevel: 'off', queryMode: 'manual' },
    });
  const { sessionId: neo } = await create();
  const { sessionId: plain } = await create();
  const raw = app.db.getDatabase();
  new NeoRepository(raw).reserveBinding({ sessionId: neo, kind: 'neo', projectId: null });

  const registry = app.sessionManager.getOperationRegistry();
  const invoke = async <T>(sessionId: string, name: string, input: unknown = {}) => {
    const result = await invokeOperation(registry, name, input, {
      source: 'mcp',
      sessionId,
      role: 'universal_read',
    });
    assert.equal(result.kind, 'completed', JSON.stringify(result));
    return (result as { value: T }).value;
  };
  const topic = 'github/synthetic/widgets/pull_request/7';
  for (const sessionId of [neo, plain]) {
    await invoke(sessionId, 'event.external.subscribe', { topicPattern: `${topic}.*` });
    const subscriptions = await invoke<{ stored: { topic: string }[] }>(
      sessionId,
      'event.external.subscription.list'
    );
    assert.equal(subscriptions.stored[0]?.topic, `${topic}.*`);
  }
  const store = new SessionExternalEventStore(raw);
  const publisher = new ExternalEventService(store, app.internalEventBus, (event) =>
    app.db.gateway.run(ingestSessionEvent, event)
  );
  const now = Date.now();
  const event = (id: string, action: string, urgency: 'immediate' | 'queued') => ({
    id: id.toLowerCase().replaceAll(' ', '-'),
    spaceId: SESSION_EVENT_SCOPE,
    source: 'github',
    topic: `${topic}.${action}`,
    dedupeKey: id.toLowerCase().replaceAll(' ', '-'),
    occurredAt: now,
    ingestedAt: now,
    summary: id,
    payload: {
      prNumber: 7,
      prUrl: 'https://github.com/synthetic/widgets/pull/7',
      actor: urgency === 'immediate' ? 'synthetic-reviewer[bot]' : 'synthetic-reviewer',
      body: id,
    },
  });
  const legacy = event('Already mailed before upgrade', 'review_submitted', 'queued');
  const review = event('Please tighten the example', 'review_submitted', 'queued');
  const comment = event('Thanks for the update', 'review_comment_polled', 'immediate');
  const storedText = (id: string) => {
    const record = store.getById(id);
    assert(record);
    return sessionEventText(record.event);
  };
  const reroute = async (id: string) => {
    const record = store.getById(id);
    assert(record);
    await app.internalEventBus.publish('externalEvent.published', {
      ...record.event,
      namespaceId: SESSION_EVENT_SCOPE,
      eventId: id,
    });
  };
  const delivery = (record: ReturnType<typeof event>) => ({
    sessionId: neo,
    messageUuid: sessionEventMessageUuid(record.id, neo),
    text: storedText(record.id),
    mode: 'immediate' as const,
  });
  const mailbox = (sessionId: string) =>
    app.jobQueue
      .listActiveByPayload('mailbox', { 'to.sessionId': sessionId })
      .map((job) => parseMailboxEntry(job.payload));
  const deliveries = () =>
    invoke<{ deliveries: { eventId: string; state: string }[] }>(
      neo,
      'event.external.delivery.list'
    );

  await app.db.gateway.run(ingestSessionEvent, legacy);
  const legacyReceipt = await mailSessionEvent(app.jobQueue, delivery(legacy));
  assert.equal(legacyReceipt.kind, 'enqueued');
  await reroute(legacy.id);
  await publisher.publish(review);
  await publisher.publish(comment);
  await reroute(review.id);
  const before = mailbox(neo).map((entry) => entry?.message.message.content);
  evidence.before = before;
  assert.deepEqual(
    before,
    [storedText(legacy.id)],
    'only the legacy message is queued before Neo settles'
  );
  assert.equal(mailbox(plain).length, 3, 'plain sessions still receive standalone notices');
  assert.equal(
    (await deliveries()).deliveries.filter(({ state }) => state === 'pending').length,
    3
  );

  raw
    .prepare('UPDATE sessions SET processing_state = ? WHERE id = ?')
    .run(
      JSON.stringify({ status: 'processing', messageId: 'next-synthetic-turn', phase: 'thinking' }),
      neo
    );
  const settle = () =>
    app.internalEventBus.publish('session.updated', {
      sessionId: neo,
      processingState: { status: 'idle' },
    });
  const held = app.jobQueue.listActiveByPayload('neo_notes', { 'to.sessionId': neo });
  assert.equal(held.length, 2);
  const first = Math.min(...held.map((job) => job.createdAt));
  const deadlineAt = first + 10 * 60_000;
  const start = performance.now();
  Date.now = () => deadlineAt - 500 + Math.floor(performance.now() - start);
  await settle();
  assert.equal(mailbox(neo).length, 1, 'settling before the deadline releases nothing');
  evidence.pendingOnSettle = held.length;
  const timer = setTimeout(() => queued.reject(new Error('Missing deadline wake')), 5000);
  try {
    await queued.promise;
  } finally {
    clearTimeout(timer);
  }
  const [round] = mailbox(neo).filter((entry) => entry?.origin === 'neo.attention');
  assert(round?.messageUuid);
  const waited = Date.now() - first;
  assert(waited >= 600_000 && waited < 605_000);
  evidence.waitedMs = waited;
  const roundId = round.messageUuid;
  const body = String(round.message.message.content);
  evidence.round = body;
  assert.match(body, /## P2/);
  for (const record of [review, comment]) {
    for (const line of storedText(record.id).split('\n')) assert(body.includes(line));
    const { key, fingerprint } = sessionEventSubmission(delivery(record));
    assert.deepEqual(app.jobQueue.submissionReceipt(key, fingerprint), {
      kind: 'enqueued',
      id: round.id,
    });
    await reroute(record.id);
  }
  await settle();
  assert.equal(mailbox(neo).length, 2, 'replays add no second round');
  assert(!body.includes(legacy.summary));

  app.jobProcessor.start();
  const deadline = performance.now() + 10_000;
  const deferred = () =>
    hub.request<{ messages: { uuid: string; text: string }[] }>('session.messages.byStatus', {
      sessionId: neo,
      status: 'deferred',
    });
  for (;;) {
    const { messages } = await deferred();
    const matching = messages.filter(({ uuid }) => uuid === roundId);
    if (matching.length) {
      assert.deepEqual(
        matching.map(({ text }) => text),
        [body]
      );
      evidence.message = matching[0];
      break;
    }
    assert(performance.now() < deadline, 'the P2 round did not reach the session reader');
    await Bun.sleep(25);
  }
  assert(app.db.getSDKMessageRepo().markDeliveryFailedByUuid(neo, roundId));
  const observed = (await deliveries()).deliveries;
  evidence.deliveries = observed;
  assert.deepEqual(Object.fromEntries(observed.map(({ eventId, state }) => [eventId, state])), {
    [legacy.id]: 'pending',
    [review.id]: 'failed',
    [comment.id]: 'failed',
  });
  evidence.pass = true;
} finally {
  DbGateway.prototype.run = runOp;
  Date.now = realNow;
  await transport.close();
  await app.cleanup();
  writeFileSync(
    join(run, 'evidence/external-events-round.json'),
    JSON.stringify(evidence, null, 2)
  );
}
