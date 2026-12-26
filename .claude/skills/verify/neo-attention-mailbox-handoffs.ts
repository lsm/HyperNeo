import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { renderAddress } from '../../../packages/daemon/src/lib/mailbox/address.ts';
import { createUlid } from '../../../packages/daemon/src/lib/mailbox/ulid.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { JobQueueProcessor } from '../../../packages/daemon/src/storage/job-queue-processor.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const name of ['workspace', 'evidence']) mkdirSync(join(run, name));
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));
globalThis.fetch = (() => {
  throw new Error('External HTTP is disabled');
}) as typeof fetch;

let expiry: JobQueueProcessor | undefined;
const register = JobQueueProcessor.prototype.register;
JobQueueProcessor.prototype.register = function (...args) {
  if (args[0] === 'mailbox.expire') expiry = this;
  return Reflect.apply(register, this, args);
};
const app = await createDaemonApp({
  config: {
    ...getConfig({
      port: 0,
      host: '127.0.0.1',
      dbPath: join(run, 'data/daemon.db'),
      workspaceRoot: join(run, 'workspace'),
    }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
}).finally(() => {
  JobQueueProcessor.prototype.register = register;
});

const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: createLocalSocket,
});
hub.registerTransport(transport);

const realNow = Date.now;
const evidence: Record<string, unknown> = {};
const jobs = app.jobQueue;
const raw = app.db.getDatabase();
const sleep = () => new Promise((resolve) => setTimeout(resolve, 25));
const waitFor = async <T>(read: () => Promise<T | undefined> | T | undefined, label: string) => {
  const deadline = performance.now() + 6000;
  while (performance.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await sleep();
  }
  return assert.fail(label);
};
const messages = (sessionId: string, status: string) =>
  hub.request<{ messages: { uuid: string; text: string }[] }>('session.messages.byStatus', {
    sessionId,
    status,
  });
const matches = async (sessionId: string, text: string) => {
  const pages = await Promise.all(
    ['deferred', 'enqueued'].map((status) => messages(sessionId, status))
  );
  return pages.flatMap((page) => page.messages.filter((message) => message.text.includes(text)));
};

try {
  assert(app.server.port && app.server.port !== 8399);
  assert(expiry);
  await expiry.stop();
  await transport.initialize();
  const create = async () =>
    (
      await hub.request<{ sessionId: string }>('session.create', {
        workspacePath: join(run, 'workspace'),
        config: {
          provider: 'anthropic',
          model: 'sonnet',
          thinkingLevel: 'off',
          queryMode: 'manual',
        },
      })
    ).sessionId;
  const neo = await create();
  const worker = await create();
  const plain = await create();
  new NeoRepository(raw).reserveBinding({ sessionId: neo, kind: 'neo', projectId: null });
  raw
    .prepare(
      "UPDATE sessions SET processing_state = ?, config = json_set(config, '$.toolProfile', 'desktop') WHERE id = ?"
    )
    .run(
      JSON.stringify({ status: 'processing', messageId: 'synthetic-turn', phase: 'thinking' }),
      neo
    );
  const handoff = `Synthetic work handoff ${'x'.repeat(4200)} end of handoff`;
  const send = (sessionId: string, message: string, human = false) =>
    hub.request<{ ok: boolean; value: { receipt: { inputId: string } } }>('operation.invoke', {
      name: 'work.send',
      input: {
        ref: { adapter: 'hyperneo', id: sessionId },
        message,
        ...(!human && { from: renderAddress({ kind: 'session', sessionId: worker }) }),
      },
    });
  const sent = await send(neo, handoff);
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const inputId = sent.value.receipt.inputId;
  await waitFor(
    () =>
      jobs.getLatestByPayload('mailbox', { messageUuid: inputId })?.status === 'completed' ||
      undefined,
    'work.send left an unfinished mailbox job'
  );
  assert.deepEqual(
    await matches(neo, 'Synthetic work handoff'),
    [],
    'busy Neo got a standalone handoff'
  );
  const direct = await send(plain, 'Ordinary work handoff');
  assert.equal(direct.ok, true, JSON.stringify(direct));
  evidence.plain = await waitFor(
    async () => (await matches(plain, 'Ordinary work handoff'))[0],
    'ordinary work handoff did not arrive'
  );

  const expiredInput = (messageUuid: string, runAt: number) =>
    jobs.enqueue({
      queue: 'mailbox',
      runAt,
      payload: {
        id: createUlid(Date.now() - 120_000),
        to: { kind: 'session', sessionId: worker },
        origin: renderAddress({ kind: 'session', sessionId: neo }),
        messageUuid,
        message: {
          type: 'user',
          message: { content: 'Expired synthetic input' },
          parent_tool_use_id: null,
        },
        status: 'enqueued',
        deliveryMode: 'immediate',
        policy: { ttlMs: 60_000, maxAttempts: 5, priority: 0 },
      },
    });
  const failure = (messageUuid: string) =>
    waitFor(async () => {
      const status = await hub.request<{ status: string }>('operation.invoke', {
        name: 'message.status',
        input: { sessionId: worker, messageId: messageUuid },
      });
      return status.status === 'failed' ? status : undefined;
    }, 'expired message did not fail');
  const messageUuid = 'synthetic-expired-message';
  const expired = expiredInput(messageUuid, Date.now() + 60_000);
  const [sweep] = jobs.listJobs({ queue: 'mailbox.expire', status: 'pending', limit: 1 });
  assert(sweep);
  raw.prepare('UPDATE job_queue SET run_at = 0 WHERE id = ?').run(sweep.id);
  assert.equal(await expiry.tick(), 1);
  evidence.expired = await failure(messageUuid);
  assert.equal(jobs.getJob(expired.id)?.status, 'dead');

  const seen = await waitFor(async () => {
    const rows = await matches(neo, messageUuid);
    return rows.length ? rows : undefined;
  }, 'the expiry notice never reached busy Neo');
  evidence.round = seen;
  assert.equal(seen.length, 1);
  assert.match(seen[0].text, /## P1/);
  assert.match(seen[0].text, /## P2/);
  assert(seen[0].text.includes(handoff), 'the full handoff did not reach Neo');
  const sender = renderAddress({ kind: 'session', sessionId: worker });
  assert(seen[0].text.includes(sender), 'the handoff lost the sender address');
  assert(seen[0].text.includes(inputId), 'the handoff lost the original message ID');
  assert(!seen[0].text.includes('Use the report MCP tool'), 'expected a desktop-profile handoff');
  assert.deepEqual(await matches(neo, 'Synthetic work handoff'), seen);

  const deadUuid = 'synthetic-dead-letter';
  const dead = expiredInput(deadUuid, Date.now());
  evidence.dead = await failure(deadUuid);
  assert.equal(jobs.getJob(dead.id)?.status, 'dead');
  const deadNotices = await waitFor(async () => {
    const rows = await matches(neo, deadUuid);
    return rows.length ? rows : undefined;
  }, 'the delivery dead-letter notice never reached busy Neo');
  assert.equal(deadNotices.length, 1);
  assert.match(deadNotices[0].text, /## P1/);
  evidence.deadNotices = deadNotices;

  const human = await send(neo, 'Direct human handoff', true);
  assert.equal(human.ok, true, JSON.stringify(human));
  const humanInput = await waitFor(
    async () => (await matches(neo, 'Direct human handoff'))[0],
    'direct human handoff did not arrive'
  );
  assert.equal(humanInput.text, 'Direct human handoff');
  evidence.human = humanInput;

  const defaultBinding = NeoRepository.prototype.defaultBinding;
  const retryText = 'Handoff while the attention target is unavailable';
  let retryId: string;
  try {
    NeoRepository.prototype.defaultBinding = () => null;
    const retry = await send(neo, retryText);
    assert.equal(retry.ok, true, JSON.stringify(retry));
    retryId = retry.value.receipt.inputId;
    const attempt = await waitFor(() => {
      const job = jobs.getLatestByPayload('mailbox', { messageUuid: retryId });
      return job && (job.status === 'completed' || job.retryCount > 0) ? job : undefined;
    }, 'handoff was never attempted');
    const unexpected = await matches(neo, retryText);
    evidence.unavailable = { mailboxStatus: attempt.status, standalone: unexpected.length };
    assert.deepEqual(unexpected, [], 'unavailable attention leaked a standalone handoff');
    assert.equal(attempt.status, 'pending');
    raw.prepare('UPDATE job_queue SET run_at = 0 WHERE id = ?').run(attempt.id);
  } finally {
    NeoRepository.prototype.defaultBinding = defaultBinding;
  }
  await waitFor(
    () =>
      jobs.getLatestByPayload('mailbox', { messageUuid: retryId })?.status === 'completed' ||
      undefined,
    'handoff did not retry after the attention target returned'
  );
  const settle = () =>
    app.internalEventBus.publish('session.updated', {
      sessionId: neo,
      processingState: { status: 'idle' },
    });
  await settle();
  const held = jobs.listActiveByPayload('neo_notes', { 'to.sessionId': neo });
  assert.equal(held.length, 1, 'expected one held retry after settling');
  assert.deepEqual(await matches(neo, retryText), [], 'the retry bypassed P2 batching');
  const deadline = held[0].createdAt + 10 * 60_000;
  const offset = deadline - realNow();
  Date.now = () => realNow() + offset;
  await settle();
  const retried = await waitFor(
    async () => (await matches(neo, retryText))[0],
    'the retried handoff did not arrive'
  );
  assert.match(retried.text, /## P2/);
  assert(retried.text.includes(retryId));
  evidence.retried = retried;
} finally {
  Date.now = realNow;
  evidence.held = jobs.listJobs({ queue: 'neo_notes', limit: 20 }).map(({ payload, status }) => ({
    kind: (payload.neoAttention as { kind?: string } | undefined)?.kind ?? null,
    status,
  }));
  await transport.close();
  await expiry?.stop();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/mailbox-handoffs.json'), JSON.stringify(evidence, null, 2));
}
console.log('one P1 expiry notice and one full P2 handoff reached busy Neo together');
console.log('one P1 dead-letter notice and one standalone human handoff reached Neo');
console.log('one handoff retried through P2 after the attention target returned');
