import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { canonicalJson } from '../../../packages/daemon/src/lib/agent/prompt-comparison.ts';
import {
  mailSessionEvent,
  SESSION_EVENT_ORIGIN,
} from '../../../packages/daemon/src/lib/external-events/session-event-delivery.ts';
import { createMailboxEntry } from '../../../packages/daemon/src/lib/mailbox/entry.ts';
import { planNeoRound } from '../../../packages/daemon/src/lib/neo/attention/round-plan.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { neoAttentionCommitRound } from '../../../packages/daemon/src/storage/repositories/neo-attention-round-write.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import {
  NeoWakeQueueRepository,
  readHeldNeoNotes,
} from '../../../packages/daemon/src/storage/repositories/neo-wake-queue-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
mkdirSync(join(run, 'evidence'), { recursive: true });
globalThis.fetch = (() => {
  throw new Error('External HTTP is disabled');
}) as typeof fetch;

const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
const port = app.server.port;
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${port}/ws`,
  createSocket: (url) => createLocalSocket(url),
});
hub.registerTransport(transport);
const evidence: Record<string, unknown> = { port, passed: false };
const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

try {
  assert(port && port !== 8399);
  await app.jobProcessor.stop();
  const sessionId = 'neo:10000000-0000-4000-8000-000000001270';
  const now = Date.now();
  const timestamp = new Date(now).toISOString();
  await app.db.createSession({
    id: sessionId,
    title: 'Synthetic Neo',
    workspacePath: run,
    status: 'active',
    createdAt: timestamp,
    lastActiveAt: timestamp,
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
  const db = app.db.getDatabase();
  new NeoRepository(db).reserveBinding({ sessionId, kind: 'neo', projectId: null });
  const queue = new NeoWakeQueueRepository(db);
  const jobs = app.jobQueue;
  const to = { kind: 'session' as const, sessionId };

  function hold(messageUuid: string, text: string) {
    const origin = SESSION_EVENT_ORIGIN;
    const message = {
      type: 'user' as const,
      message: { role: 'user' as const, content: text },
      parent_tool_use_id: null,
      inputKind: 'system' as const,
      neoWakeEvent: true,
    };
    const key = digest([origin, to, messageUuid]);
    const fingerprint = digest([to, origin, messageUuid, message]);
    queue.holdOnce(createMailboxEntry({ to, origin, messageUuid, message }), 'synthetic');
    const job = jobs.getLatestByPayload('neo_notes', { messageUuid });
    assert(job);
    jobs.snapshotPayload(job.id, 'neoProducerReceipt', { key, fingerprint });
    const saved = jobs.getJob(job.id);
    assert(saved);
    return {
      id: messageUuid,
      version: { jobId: saved.id, payloadHash: digest(saved.payload) },
      kind: 'external_event',
      subject: { type: 'todo', id: messageUuid },
      since: now,
      text,
      level: 2 as const,
      heldAt: now,
      covered: false,
    };
  }

  const plan = (row: ReturnType<typeof hold>) =>
    planNeoRound(
      [row],
      [
        {
          kind: 'ask.idle',
          subject: { type: 'ask', id: row.id },
          since: now,
          text: 'Work is idle.',
          covered: false,
        },
      ],
      [],
      { busy: true, settled: true },
      now
    );
  const commit = (round: ReturnType<typeof plan>) =>
    app.db.gateway.run(neoAttentionCommitRound, {
      sessionId,
      plan: round,
      now,
      deliveryMode: 'defer',
    });
  const mailbox = () => jobs.listActiveByPayload('mailbox', { 'to.sessionId': sessionId });
  const told = () => db.prepare('SELECT kind, id, times FROM neo_turn_told').all();

  const original = hold('release-event', 'The release passed its checks.');
  const round = plan(original);
  assert(round.message);
  const [first, replay] = await Promise.all([commit(round), commit(round)]);
  assert.equal(first.kind, 'enqueued');
  assert.deepEqual(replay, first);
  assert.deepEqual(
    await mailSessionEvent(jobs, {
      sessionId,
      messageUuid: original.id,
      text: original.text,
      mode: 'immediate',
    }),
    first,
    'the old producer reads its unchanged dedupe key'
  );
  assert.equal(
    jobs.submissionReceipt(`neo-note:synthetic:${original.id}:${sessionId}`, 'v1'),
    round.message.uuid
  );
  assert.equal(mailbox().length, 1);
  assert.deepEqual(told(), [{ kind: 'ask.idle', id: original.id, times: 1 }]);

  await transport.connect();
  app.jobProcessor.start();
  const sdk = app.db.getSDKMessageRepo();
  const deadline = performance.now() + 10_000;
  while (sdk.getUserSendStatus(sessionId, round.message.uuid) !== 'deferred') {
    assert(performance.now() < deadline, 'the round did not reach the deferred message list');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await app.jobProcessor.stop();
  const deferred = await hub.request<{
    messages: { uuid: string; text: string; status: string }[];
    total: number;
  }>('session.messages.byStatus', { sessionId, status: 'deferred' });
  assert.equal(deferred.total, 1);
  assert.equal(deferred.messages.length, 1);
  assert.equal(deferred.messages[0].uuid, round.message.uuid);
  assert.equal(deferred.messages[0].text, round.message.text);
  evidence.delivered = { first, replay, deferred };

  const replaced = hold('replaced-event', 'Old report');
  db.prepare(
    "UPDATE job_queue SET payload=json_set(payload, '$.message.message.content', ?) WHERE id=?"
  ).run('New report', replaced.version.jobId);
  const replacedOutcome = await commit(plan(replaced));
  assert.deepEqual(replacedOutcome, { kind: 'stale', id: replaced.id });
  assert.equal(jobs.getJob(replaced.version.jobId)?.status, 'pending');

  const consumed = hold('consumed-event', 'Read by the old digest');
  queue.attach(sessionId, [], undefined, 'earlier-digest');
  const consumedOutcome = await commit(plan(consumed));
  assert.deepEqual(consumedOutcome, { kind: 'stale', id: consumed.id });
  assert.equal(
    jobs.submissionReceipt(`neo-note:synthetic:${consumed.id}:${sessionId}`, 'v1'),
    'earlier-digest'
  );
  assert.equal(mailbox().length, 0);
  assert.deepEqual(told(), [{ kind: 'ask.idle', id: original.id, times: 1 }]);
  evidence.rejected = { replaced: replacedOutcome, consumed: consumedOutcome, told: told() };

  const image = {
    type: 'image' as const,
    source: {
      type: 'base64' as const,
      media_type: 'image/png' as const,
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jF2cAAAAASUVORK5CYII=',
    },
  };
  const reportId = 'synthetic-worker-report';
  queue.holdOnce(
    createMailboxEntry({
      to,
      origin: 'session:synthetic-worker',
      messageUuid: reportId,
      message: {
        type: 'user',
        parent_tool_use_id: null,
        workerReportKind: 'failed',
        message: { content: [{ type: 'text', text: 'The worker included a screenshot.' }, image] },
      },
    }),
    'worker.report',
    {
      kind: 'worker.report',
      level: 1,
      subject: { type: 'todo', id: 'synthetic-worker-todo' },
      since: now,
      latestOnly: false,
    }
  );
  const report = readHeldNeoNotes(db, sessionId).find(({ id }) => id === reportId);
  assert(report);
  const reportPlan = planNeoRound([{ ...report, covered: false }], [], [], {
    busy: true,
    settled: false,
  }, now);
  assert(reportPlan.message);
  evidence.workerReport = { message: reportPlan.message };
  assert.match(reportPlan.message.text, /The worker included a screenshot\./);
  assert.equal((await commit(reportPlan)).kind, 'enqueued');
  assert(JSON.stringify(mailbox()[0].payload).includes(image.source.data), 'the round must carry the original image');
  evidence.passed = true;
  console.log('PASS: one deferred round, original receipt replayed, two stale plans refused');
} finally {
  await transport.close();
  hub.cleanup();
  await app.cleanup();
  evidence.resourcesStopped = true;

  writeFileSync(
    join(run, 'evidence/neo-attention-round-commit.json'),
    JSON.stringify(evidence, null, 2)
  );
}
