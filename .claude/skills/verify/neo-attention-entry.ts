import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { InternalEventBus, type DaemonInternalEventMap } from '../../../packages/daemon/src/lib/internal-event-bus.ts';
import { createMailboxEntry } from '../../../packages/daemon/src/lib/mailbox/entry.ts';
import { deliverNeoTurnReport } from '../../../packages/daemon/src/lib/neo/turn-report.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoWakeQueueRepository } from '../../../packages/daemon/src/storage/repositories/neo-wake-queue-repository.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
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
const events = new InternalEventBus<DaemonInternalEventMap>();
const service = createNeoService(app.db, app.sessionManager, app.messageHub, events);
const evidence: Record<string, unknown> = { port, passed: false };

try {
  assert(port && port !== 8399);
  await app.jobProcessor.stop();
  const sessionId = 'neo:10000000-0000-4000-8000-000000001274';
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
  db.prepare('UPDATE sessions SET processing_state = ? WHERE id = ?').run(
    JSON.stringify({ status: 'processing', messageId: 'synthetic-turn', phase: 'thinking' }),
    sessionId
  );
  const queue = new NeoWakeQueueRepository(db);
  const jobs = app.jobQueue;
  const active = (lane: string) => jobs.listActiveByPayload(lane, { 'to.sessionId': sessionId });
  const tell = (kind: string, text: string, facts: Record<string, unknown> = {}, since = now, id = 'synthetic-step') =>
    service.attend({ kind, subject: { type: 'todo', id }, since, facts: { text, ...facts } });
  const legacy = (text: string) =>
    queue.hold(createMailboxEntry({
      to: { kind: 'session', sessionId },
      origin: 'session:synthetic',
      messageUuid: text,
      message: { type: 'user', parent_tool_use_id: null, message: { content: text } },
    }));

  await tell('work.cleanup', 'Cleaned the synthetic workspace');
  await events.publish('session.updated', { sessionId, processingState: { status: 'idle' } });
  const p4Only = { messages: active('mailbox').length, held: active('neo_notes').length };
  assert.deepEqual(p4Only, { messages: 0, held: 1 }, 'P4 alone stays held after turn settlement');
  evidence.p4Only = p4Only;
  await tell('todo.wait_ended', 'The build wait ended');
  await tell('todo.wait_ended', 'The build wait ended');
  await tell('turn.report', 'Old progress', { status: 'working' });
  await tell('turn.report', 'New progress', { status: 'working' }, now + 1);
  await tell('turn.report', 'Old progress replay', { status: 'working' }, now);
  assert.equal(active('mailbox').length, 0, 'only P1 requests an immediate round');

  legacy('Legacy for the prompt');
  const attached = JSON.stringify(queue.attach(sessionId, 'Human prompt', undefined, 'human-prompt'));
  evidence.attached = attached;
  assert.match(attached, /Legacy for the prompt/);
  assert.doesNotMatch(attached, /Cleaned the synthetic workspace|The build wait ended|progress/,
    'legacy attach leaves all level rows for the round');

  legacy('Legacy for the timer');
  queue.flushDue(Date.now() + 16 * 60_000, {
    sdkMessageRepo: app.db.getSDKMessageRepo(),
    jobQueue: jobs,
    hold: 'immediate',
  });
  assert.equal(active('neo_notes').length, 3, 'the timer only releases legacy rows');

  await tell('todo.stalled', 'The synthetic step is stalled');
  await tell('worker.session_error', 'The synthetic worker disconnected');
  await tell('worker.session_error', 'The synthetic worker disconnected');
  const [wake, ...extra] = active('mailbox');
  assert(wake);
  assert.deepEqual(extra, [], 'a replay adds no second message');
  const { messageUuid: uuid, message } = wake.payload as unknown as ReturnType<typeof createMailboxEntry>;
  assert(uuid);
  const body = message.message.content;
  assert.equal(typeof body, 'string');
  assert.match(String(body), /# Neo attention round[\s\S]*## P1[\s\S]*disconnected[\s\S]*## P2[\s\S]*## P4[\s\S]*Cleaned the synthetic workspace/);
  assert.match(String(body), /New progress/);
  assert.doesNotMatch(String(body), /Old progress|Legacy|step is stalled/);
  assert.equal(String(body).match(/The build wait ended/g)?.length, 1);
  assert.equal(String(body).match(/Cleaned the synthetic workspace/g)?.length, 1);

  assert.equal(active('neo_notes').length, 1, 'P1 leaves the stalled line due');
  await events.publish('session.updated', { sessionId, processingState: { status: 'idle' } });
  const settle = active('mailbox')[1]?.payload as unknown as ReturnType<typeof createMailboxEntry>;
  assert.match(String(settle?.message.message.content), /## P3[\s\S]*The synthetic step is stalled/);
  assert.equal(active('neo_notes').length, 0);
  await transport.connect();
  app.jobProcessor.start();
  const deadline = performance.now() + 10_000;
  while (app.db.getSDKMessageRepo().getUserSendStatus(sessionId, uuid) !== 'deferred') {
    assert(performance.now() < deadline, 'the P1 round did not reach the deferred message list');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await app.jobProcessor.stop();
  const delivered = await hub.request<{
    messages: { uuid: string; text: string }[];
  }>('session.messages.byStatus', { sessionId, status: 'deferred' });
  assert.deepEqual(delivered.messages.filter((entry) => entry.uuid === uuid).map((entry) => entry.text), [body]);
  evidence.delivered = delivered;
  const pagesAt = active('mailbox').length;
  const progress = ['Build Alpha', 'Build Beta'].map((label) => `${label} ${'🚀'.repeat(600)}`);
  for (const text of progress) await tell('todo.wait_ended', text);
  await tell('worker.session_error', 'Inspect these two builds');
  const nextMessages = () =>
    active('mailbox').slice(pagesAt).map(({ payload }) =>
      String((payload as unknown as ReturnType<typeof createMailboxEntry>).message.message.content));
  const [first] = nextMessages();
  assert.match(first, /## P1[\s\S]*Inspect these two builds/);
  assert(Buffer.byteLength(first) <= 4096, 'mixed rounds keep the 4 KiB budget');
  assert.equal(active('neo_notes').length, 1, 'one unseen progress line remains pending');
  await events.publish('session.updated', { sessionId, processingState: { status: 'idle' } });
  const pages = nextMessages();
  assert.equal(pages.length, 2);
  assert.equal(active('neo_notes').length, 0);
  for (const text of progress) assert.equal(pages.filter((page) => page.includes(text)).length, 1);
  evidence.bounded = pages.map((text) => ({ bytes: Buffer.byteLength(text), text }));
  const reportStart = active('mailbox').length;
  await tell('turn.report', 'The todo is waiting on a decision', {}, now + 2, 'decision-step');
  await service.attend({
    kind: 'turn.report',
    subject: { type: 'todo', id: 'decision-step' },
    since: 0,
    reportedAt: now,
    facts: { text: 'Edited worker output', status: 'needs_you' },
  });
  const repaired = active('mailbox').slice(reportStart).map(({ payload }) =>
    String((payload as unknown as ReturnType<typeof createMailboxEntry>).message.message.content));
  assert.equal(repaired.length, 1, 'a todo notice cannot suppress a subsequent worker report');
  assert.match(repaired[0], /## P1[\s\S]*Edited worker output[\s\S]*## P2[\s\S]*waiting on a decision/);
  evidence.reportAfterTodoNotice = repaired[0];
  const ask = service.todos.openMatter({
    id: 'chronology-ask',
    sessionId,
    projectId: null,
    originMessageId: null,
    title: 'Report chronology',
    request: 'Observe two worker reports',
    createdAt: now,
  });
  const todo = service.todos.addTodo('chronology-step', ask.id, {
    title: 'Check worker reports',
    doneWhen: 'Both observations have been read',
    instruction: null,
    named: null,
    check: null,
  }, now);
  const worker = { adapter: 'hyperneo', id: 'synthetic-worker' };
  const output = (id: string, at: number, message: string) =>
    deliverNeoTurnReport(ask, todo, 'chronology-dispatch', worker, { status: 'running' },
      { id, at, message }, (event) => service.attend(event), service.todoSessions.turnReports);
  const beforeChronology = active('mailbox').length;
  const newerAt = now + 20;
  await output('later-turn', newerAt, 'Newer worker report');
  await output('earlier-turn', now + 10, 'Older worker report arrived late');
  await events.publish('session.updated', { sessionId, processingState: { status: 'idle' } });
  const [chronology] = active('mailbox').slice(beforeChronology).map(({ payload }) =>
    String((payload as unknown as ReturnType<typeof createMailboxEntry>).message.message.content));
  assert(chronology.includes(`Newer worker report (since ${new Date(newerAt).toISOString()})`), chronology);
  assert.doesNotMatch(chronology, /Older worker report|1970-01-01/);
  evidence.reportChronology = chronology;
  const repeatStart = active('mailbox').length;
  const condition = {
    kind: 'todo.blocked',
    subject: { type: 'todo', id: 'repeating-blocker' },
    since: now,
    facts: { text: 'A repeated blocker needs a decision' },
  };
  await service.attention(condition, now);
  await events.publish('session.updated', { sessionId, processingState: { status: 'idle' } });
  await service.attention(condition, now + 24 * 3_600_000);
  await events.publish('session.updated', { sessionId, processingState: { status: 'idle' } });
  const repeats = active('mailbox').slice(repeatStart).map(({ payload }) =>
    String((payload as unknown as ReturnType<typeof createMailboxEntry>).message.message.content));
  assert.equal(repeats.length, 2);
  assert.match(repeats[0], /repeated blocker needs a decision \(told 0 times/);
  assert.match(repeats[1], /repeated blocker needs a decision \(told 1 time before this round/);
  evidence.heldRepeats = repeats;
  evidence.passed = true;
  console.log('PASS: legacy attach and flush, one deferred P1/P2/P4 round, report replacement and replay');
} catch (error) {
  evidence.error = String(error);
  throw error;
} finally {
  await transport.close();
  hub.cleanup();
  await service.dispose();
  await app.cleanup();
  evidence.resourcesStopped = true;
  writeFileSync(join(run, 'evidence/neo-attention-entry.json'), JSON.stringify(evidence, null, 2));
}
