import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { planNeoRound } from '../../../packages/daemon/src/lib/neo/attention/round-plan.ts';
import {
  createNeoAttention,
  neoAttentionDelivery,
} from '../../../packages/daemon/src/lib/neo/attention/tell.ts';
import {
  CODING_PR_REMINDER_GAPS,
  planCodingReminder,
} from '../../../packages/daemon/src/lib/neo/packs/coding/pr-reminder.ts';
import { codingReminderStates } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-reminder-worker.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { gatewayFor } from '../../../packages/daemon/src/storage/db-gateway/db-gateway.ts';
import { neoAttentionCommitRound } from '../../../packages/daemon/src/storage/repositories/neo-attention-round-write.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { readHeldNeoNotes } from '../../../packages/daemon/src/storage/repositories/neo-wake-queue-repository.ts';
import { SDKMessageRepository } from '../../../packages/daemon/src/storage/repositories/sdk-message-repository.ts';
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

const HOUR = 3_600_000;
const kind = 'coding.pr_adrift';
const subject = 'synthetic/widgets#7@1000';
const sessionId = 'neo:10000000-0000-4000-8000-000000001308';
const config = getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') });
const evidence: Record<string, unknown> = { passed: false };
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;

async function boot() {
  app = await createDaemonApp({ config, verbose: false });
  await app.jobProcessor.stop();
  assert(app.server.port && app.server.port !== 8399);
  return app;
}
const db = () => (app ?? assert.fail('daemon not running')).db.getDatabase();
const states = () =>
  gatewayFor(db()).run(codingReminderStates, { kind, subject, neoSessionId: sessionId });
async function sweep(now: number) {
  const plan = planCodingReminder(await states(), CODING_PR_REMINDER_GAPS, now);
  if (plan.send === 'reminder')
    await createNeoAttention({
      kinds: () => [{ id: kind, decide: () => 2, render: ({ facts }) => String(facts.text) }],
      read: () => ({ covered: false, latestReportAt: null }),
      hold: neoAttentionDelivery(db(), () => sessionId).hold,
      dropped: () => {},
    })(
      {
        kind,
        subject: { type: 'pr', id: subject },
        since: 1000,
        identityText: plan.identityText,
        facts: { text: `synthetic/widgets#7 has nobody (${plan.identityText}).` },
      },
      now
    );
  return plan;
}
const receipts = () =>
  (
    db()
      .prepare("SELECT count(*) AS n FROM message_send_receipts WHERE key LIKE 'neo-note:%'")
      .get() as { n: number }
  ).n;

try {
  await boot();
  const timestamp = new Date().toISOString();
  await app!.db.createSession({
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
  new NeoRepository(db()).reserveBinding({ sessionId, kind: 'neo', projectId: null });
  const columns = db().prepare('PRAGMA table_info(pack_coding_pr_ledger)').all() as {
    name: string;
  }[];
  assert(columns.some(({ name }) => name === 'adrift_since'));
  evidence.adriftSinceColumn = true;

  assert.deepEqual(await sweep(Date.now()), { send: 'reminder', identityText: '0' });
  assert.deepEqual(await states(), [{ state: 'waiting' }]);
  await app!.cleanup();
  await boot();
  assert.deepEqual(await sweep(Date.now()), { send: null });
  assert.equal(receipts(), 1);
  evidence.heldSurvivesRestart = await states();

  const held = readHeldNeoNotes(db(), sessionId).map((row) => ({ ...row, covered: false }));
  const plan = planNeoRound(held, [], [], { busy: true, settled: true }, Date.now());
  assert(plan.message);
  await gatewayFor(db()).run(neoAttentionCommitRound, {
    sessionId,
    now: Date.now(),
    deliveryMode: 'defer',
    plan,
  });
  const sdk = new SDKMessageRepository(db());
  app!.jobProcessor.start();
  const deadline = performance.now() + 10_000;
  while (sdk.getUserSendStatus(sessionId, plan.message.uuid) !== 'deferred') {
    assert(performance.now() < deadline, 'the round was not deferred');
    await new Promise((done) => setTimeout(done, 25));
  }
  await app!.jobProcessor.stop();
  const hub = new MessageHub({ defaultSessionId: 'global' });
  const transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app!.server.port}/ws`,
    createSocket: (url) => createLocalSocket(url),
  });
  hub.registerTransport(transport);
  await transport.connect();
  const deferred = await hub.request<{ messages: { uuid: string; text: string }[] }>(
    'session.messages.byStatus',
    { sessionId, status: 'deferred' }
  );
  await transport.close();
  hub.cleanup();
  assert(
    deferred.messages.some(
      ({ uuid, text }) => uuid === plan.message?.uuid && text.includes('has nobody (0)')
    )
  );
  assert.deepEqual(await states(), [{ state: 'waiting' }]);
  assert.deepEqual(await sweep(Date.now() + 30 * HOUR), { send: null });
  evidence.deferredRoundWaits = true;

  const row = sdk.findMessageIdByUuid(sessionId, plan.message.uuid);
  assert(row);
  sdk.updateMessageStatus([row], 'consumed');
  const [got] = await states();
  assert(got?.state === 'got');
  await app!.cleanup();
  await boot();
  assert.deepEqual(await states(), [got]);
  assert.deepEqual(await sweep(got.at + HOUR), { send: null, at: got.at + 2 * HOUR });
  assert.deepEqual(await sweep(got.at + 2 * HOUR), { send: 'reminder', identityText: '1' });
  assert.equal(receipts(), 2);
  evidence.gotSurvivesRestart = got;
  evidence.secondReminderAfterTwoHours = true;
  evidence.passed = true;
  console.log('PASS: held, deferred and taken reminders read as waiting, waiting and got');
} finally {
  await app?.cleanup();
  evidence.resourcesStopped = true;
  writeFileSync(
    join(run, 'evidence/coding-pr-reminder-build.json'),
    JSON.stringify(evidence, null, 2)
  );
}
