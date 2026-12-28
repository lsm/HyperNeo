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
import { handoffDraftDirectory, readHandoff } from '../../../packages/daemon/src/lib/handoffs/outbox.ts';
import { publishTextHandoff } from '../../../packages/daemon/src/lib/handoffs/publish-text.ts';
import { enqueueMailboxEntry } from '../../../packages/daemon/src/lib/mailbox/enqueue.ts';
import { createMailboxEntry } from '../../../packages/daemon/src/lib/mailbox/entry.ts';
import { neoDerivedId } from '../../../packages/daemon/src/lib/neo/derived-id.ts';
import { planNeoRound } from '../../../packages/daemon/src/lib/neo/attention/round-plan.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { neoAttentionCommitRound } from '../../../packages/daemon/src/storage/repositories/neo-attention-round-write.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import {
  findWorkerReportReceipt,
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
      now + 10 * 60_000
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

  const consumed = hold('consumed-event', 'Read by a prior round');
  db.prepare("UPDATE job_queue SET status = 'completed' WHERE id = ?").run(consumed.version.jobId);
  db.prepare('UPDATE message_send_receipts SET receipt = ? WHERE key = ?')
    .run(JSON.stringify('earlier-round'), `neo-note:synthetic:${consumed.id}:${sessionId}`);
  const consumedOutcome = await commit(plan(consumed));
  assert.deepEqual(consumedOutcome, { kind: 'stale', id: consumed.id });
  assert.equal(
    jobs.submissionReceipt(`neo-note:synthetic:${consumed.id}:${sessionId}`, 'v1'),
    'earlier-round'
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
  const dataDir = join(run, 'data');
  const worker = 'synthetic-worker';
  const fullReport = 'Synthetic complete report. '.repeat(250);
  mkdirSync(await handoffDraftDirectory(dataDir, worker), { recursive: true, mode: 0o700 });
  const file = await publishTextHandoff(dataDir, worker, fullReport);
  assert.equal((await readHandoff(dataDir, file)).kind, 'read');
  const title = 'The worker included a screenshot and the complete report.';
  const reportText = `${title} ${'x'.repeat(4_000)} End of report.`;
  const lookUp = (incident: string, keepConsumed = false, at = now) =>
    findWorkerReportReceipt(jobs, sessionId, incident, keepConsumed, at);
  const later = now + 11 * 60_000;

  const legacyKey = 'worker-question:legacy-worker-report';
  const legacyEntry = createMailboxEntry({
    to,
    origin: `session:${worker}`,
    messageUuid: neoDerivedId(legacyKey),
    message: {
      type: 'user',
      parent_tool_use_id: null,
      workerReportKind: 'failed',
      message: { content: 'Worker report admitted by the old producer.' },
    },
  });
  const legacy = jobs.commitSubmissionReceipt(legacyKey, legacyKey, () => {
    const result = enqueueMailboxEntry(jobs, legacyEntry);
    assert.equal(result.kind, 'enqueued');
    return { kind: 'accepted', mailboxId: result.id, messageId: legacyEntry.messageUuid };
  });
  assert.deepEqual(lookUp('legacy-worker-report').receipt, legacy);
  jobs.markDead(mailbox()[0].id, 'synthetic failed legacy delivery');
  assert.equal(lookUp('legacy-worker-report').key, `${legacyKey}:${legacy.mailboxId}`);

  function holdWorker(incident: string) {
    const { key, receipt } = lookUp(incident);
    assert.equal(receipt, null);
    const entry = createMailboxEntry({
      to,
      origin: `session:${worker}`,
      messageUuid: neoDerivedId(key),
      message: {
        type: 'user',
        parent_tool_use_id: null,
        workerReportKind: 'failed',
        message: { content: [{ type: 'text', text: reportText }, image] },
      },
    });
    const producer = { key, fingerprint: key, workerReport: { files: [file] } };
    const attention = {
      kind: 'worker.report',
      level: 1 as const,
      subject: { type: 'todo', id: incident },
      since: now,
      latestOnly: false,
    };
    assert.equal(queue.holdOnce(entry, 'worker.report', attention, producer), true);
    const accepted = {
      kind: 'accepted',
      mailboxId: entry.id,
      messageId: entry.messageUuid,
      files: [file],
    };
    assert.deepEqual(lookUp(incident).receipt, accepted);
    assert.deepEqual(lookUp(incident, false, later).receipt, accepted, 'a held report stays deduplicated');
    assert.equal(queue.holdOnce(entry, 'worker.report', attention, producer), false);
    const row = readHeldNeoNotes(db, sessionId).find(({ id }) => id === entry.messageUuid);
    assert(row);
    return { row, accepted };
  }
  const incident = 'synthetic-worker-report';
  const report = holdWorker(incident);
  const reportRound = (
    row: typeof report.row,
    additional: (typeof report.row & { covered: boolean })[] = [],
    at = now
  ) =>
    planNeoRound(
      [{ ...row, covered: false }, ...additional],
      [],
      [],
      { busy: true, settled: false },
      at
    );
  const reportPlan = reportRound(report.row);
  assert(reportPlan.message);
  assert(reportPlan.message.text.includes(title));
  const firstAttempt = await commit(reportPlan);
  assert.equal(firstAttempt.kind, 'enqueued');
  assert.deepEqual(lookUp(incident).receipt, report.accepted);
  jobs.markDead(mailbox()[0].id, 'synthetic failed delivery');
  assert.equal(lookUp(incident).key, `worker-question:${incident}:${report.accepted.mailboxId}`);
  const replacement = holdWorker(incident);
  assert.notEqual(replacement.accepted.messageId, report.accepted.messageId);
  const covered = holdWorker('synthetic-covered-report');
  const review = hold('review', 'Review: ' + '🚀'.repeat(250) + ' End of review.');
  const replacementPlan = reportRound(replacement.row, [
    { ...covered.row, covered: true },
    { ...review, kind: 'external.event' },
  ], later);
  assert(replacementPlan.message);
  assert(Buffer.byteLength(replacementPlan.message.text) <= 4096);
  assert(replacementPlan.message.text.includes('Review:'));
  assert(!replacementPlan.message.text.includes('End of review.'));
  const replacementCommit = await commit(replacementPlan);
  assert.equal(replacementCommit.kind, 'enqueued');
  assert.deepEqual(await commit(replacementPlan), replacementCommit);
  assert.deepEqual(lookUp(incident).receipt, replacement.accepted);
  assert.deepEqual(lookUp('synthetic-covered-report').receipt, covered.accepted);
  assert.equal(mailbox().length, 1);
  const replacementUuid = replacementPlan.message.uuid;
  app.jobProcessor.start();
  const reportDeadline = performance.now() + 10_000;
  while (sdk.getUserSendStatus(sessionId, replacementUuid) !== 'deferred') {
    assert(performance.now() < reportDeadline, 'the replacement report was not deferred');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await app.jobProcessor.stop();
  const reader = await hub.request<typeof deferred>('session.messages.byStatus', {
    sessionId,
    status: 'deferred',
  });
  assert(
    reader.messages.some(({ uuid, text }) => uuid === replacementUuid && text.includes(title))
  );
  const delivered = sdk.getDeliveryContent(sessionId, replacementUuid);
  assert(Array.isArray(delivered?.content));
  assert(delivered.content.some((block) => block.type === 'text' && block.text === reportText));
  assert(delivered.content.some((block) => block.type === 'text' && block.text === review.text));
  assert.deepEqual(delivered.content.filter((block) => block.type === 'image'), [image]);
  assert(
    delivered.content.some(
      (block) => block.type === 'text' && block.text === JSON.stringify({ handoffFiles: [file] })
    )
  );
  const storedId = sdk.findMessageIdByUuid(sessionId, replacementUuid);
  assert(storedId);
  sdk.updateMessageStatus([storedId], 'consumed');
  assert.equal(sdk.getUserSendStatus(sessionId, replacementUuid), 'consumed');
  jobs.deleteJob(replacement.row.version.jobId);
  assert.deepEqual(lookUp(incident, false, now).receipt, replacement.accepted);
  assert.equal(lookUp(incident, false, later).receipt, null, 'a consumed cardless report can recur');
  assert.deepEqual(lookUp(incident, true, later).receipt, replacement.accepted);
  evidence.workerReport = {
    previewBytes: Buffer.byteLength(replacementPlan.message.text),
    receivedReviewBytes: Buffer.byteLength(review.text),
    receivedImageCount: 1,
    receivedHandoffSha256: file.sha256,
    legacyReceipt: legacy.messageId,
    firstReceipt: report.accepted.messageId,
    replacementReceipt: replacement.accepted.messageId,
    replacementUuid,
    coveredReceipt: covered.accepted.messageId,
  };
  evidence.passed = true;
  console.log(
    'PASS: deferred rounds, receipt replay, two stale plans, and one recovered report with an image and handoff'
  );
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
