import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { Database } from '../../../packages/daemon/src/storage/index.ts';
import { createReactiveDatabase } from '../../../packages/daemon/src/storage/reactive-database.ts';
import { SDKMessageRepository } from '../../../packages/daemon/src/storage/repositories/sdk-message-repository.ts';
import { SDKMessageHandler } from '../../../packages/daemon/src/lib/agent/sdk-message-handler.ts';
import { QueryRunner } from '../../../packages/daemon/src/lib/agent/query-runner.ts';
import { MessageQueue } from '../../../packages/daemon/src/lib/agent/message-queue.ts';
import { waitForSdkBodyCopy } from './wait-for-sdk-body-copy.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const db = new Database(join(run, 'data/daemon.db'), { messageSearchIndexFlushIntervalMs: 0 });
const messageQueue = new MessageQueue();
try {
  await db.initialize(createReactiveDatabase(db));
  const session = {
    id: 'synthetic',
    title: 'Delivery',
    workspacePath: run,
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    status: 'active' as const,
    config: { model: 'fictional' },
    metadata: {
      messageCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalCost: 0,
      toolCallCount: 0,
    },
  };
  await db.createSession(session);
  const raw = db.getDatabase();
  await db.createSession({ ...session, id: 'neo:synthetic' });
  raw.exec("INSERT INTO neo_session_bindings(session_id,kind) VALUES ('neo:synthetic', 'neo')");
  raw.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<50000)
    INSERT INTO job_queue(id,queue,payload,run_at,created_at)
    SELECT 'j'||i,'message_delivery',json_object('sessionId','synthetic','messageUuid','m'||i),i,i FROM n;
    INSERT INTO sdk_messages(id,session_id,message_type,sdk_message,timestamp,send_status,sdk_uuid,replacement_metadata_normalized)
    SELECT id,'synthetic','user','{}','2026-01-01','enqueued',json_extract(payload,'$.messageUuid'),1 FROM job_queue;`);
  const ids = ['first', 'second'];
  const repo = new SDKMessageRepository(raw);
  for (const uuid of ids) {
    repo.saveUserMessage(
      session.id,
      {
        type: 'user',
        uuid,
        session_id: session.id,
        parent_tool_use_id: null,
        message: { role: 'user', content: uuid },
      } as never,
      'enqueued'
    );
    db.getJobQueueRepo().enqueue({
      queue: 'message_delivery',
      payload: { sessionId: session.id, messageUuid: uuid },
    });
  }
  db.startSdkMessageBodyCopy();
  await waitForSdkBodyCopy(raw);
  const seen: string[] = [];
  let generation = 1;
  const consumed: string[] = [];
  new SDKMessageHandler({
    getQueryGeneration: () => generation,
    session,
    db,
    messageQueue,
    messageHub: {
      event(name: string, data: { added: { message: { content: string } }[] }) {
        assert.equal(name, 'state.sdkMessages.delta');
        seen.push(data.added[0].message.content);
      },
    },
    internalEventBus: {
      publish: async (name: string, event: { messageIds: string[] }) => {
        if (name === 'messages.statusChanged') consumed.push(...event.messageIds);
      },
    },
  } as never);
  const prepare = raw.prepare;
  let reads = 0;
  raw.prepare = function (sql: string) {
    if (/body_selection|json_extract\(payload/.test(sql)) reads++;
    return prepare.call(raw, sql);
  } as typeof raw.prepare;
  messageQueue.start();
  const sent = ids.map((id) => messageQueue.enqueueWithId(id, id));
  const stream = messageQueue.messageGenerator(session.id);
  const ms: number[] = [];
  for (const id of ids) {
    const start = performance.now();
    const item = await stream.next();
    ms.push(performance.now() - start);
    assert(!item.done);
    assert.equal(item.value.message.uuid, id);
    assert.equal(seen.at(-1), id);
    item.value.onSent();
  }
  await Promise.all(sent);
  raw.prepare = prepare;
  assert.deepEqual(seen, ids);
  for (const id of ids) assert(repo.getMessageByStatusAndUuid(session.id, 'enqueued', id));
  console.log({
    ms,
    reads,
    seen,
    plan: raw
      .prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM job_queue WHERE queue='message_delivery'
    AND json_extract(payload,'$.sessionId')=? AND json_extract(payload,'$.messageUuid')=?
    AND status IN ('pending','processing') LIMIT 1`)
      .all(session.id, ids[0]),
  });
  assert.equal(reads, 0);
  const read = db.readYieldedMessage.bind(db);
  const processing: string[] = [];
  const runner = new QueryRunner({
    session,
    db,
    messageQueue,
    getQueryGeneration: () => generation,
    isCleaningUp: () => false,
    stateManager: { setProcessing: async (id: string) => processing.push(id) },
    logger: { debug: () => {} },
  } as never);
  const settle = db.settleYieldedMessage.bind(db);
  const outcomes = [];
  const committed: string[] = [];
  db.settleYieldedMessage = async (args) => {
    const result = await settle(args);
    if (args.uuid === 'committed') generation++;
    if (args.uuid === 'cleared-after-commit') messageQueue.clear();
    if (result === 'consumed') committed.push(args.dbId);
    return result;
  };
  for (const race of [
    'replace',
    'defer',
    'clear',
    'normal',
    'committed',
    'cleared-after-commit',
    'coordinator',
  ]) {
    if (race === 'coordinator') {
      session.id = 'neo:synthetic';
    }
    const id = await db.saveUserMessage(
      session.id,
      {
        type: 'user',
        uuid: race,
        session_id: session.id,
        parent_tool_use_id: null,
        message: { role: 'user', content: race },
      } as never,
      'enqueued'
    );
    db.readYieldedMessage = async (...args) => {
      const snapshot = await read(...args);
      if (args[1] === race) {
        if (race === 'replace') generation++;
        if (race === 'defer' || race === 'coordinator')
          assert.equal(await db.writeSDKMessage('markDeliveryDeferredByUuid', session.id, race), id);
        if (race === 'clear') messageQueue.clear();
      }
      return snapshot;
    };
    const feed = runner.createMessageGeneratorWrapper(generation);
    const pending = messageQueue.enqueueWithId(race, race).catch(() => {});
    const next = messageQueue.enqueueWithId('following', 'following').catch(() => {});
    const result = await feed.next();
    const rows = await db.readPersistedAckRows(session.id, race);
    outcomes.push({
      race,
      sent: result.value?.message.content[0].text,
      status: Object.entries(rows).find(([, row]) => row?.dbId === id)?.[0],
    });
    await feed.return();
    messageQueue.clear();
    await Promise.all([pending, next]);
  }
  console.log({ outcomes, processing, seen });
  assert.deepEqual(outcomes, [
    { race: 'replace', sent: undefined, status: 'enqueued' },
    { race: 'defer', sent: 'following', status: 'deferred' },
    { race: 'clear', sent: undefined, status: 'enqueued' },
    { race: 'normal', sent: 'normal', status: 'consumed' },
    { race: 'committed', sent: 'committed', status: 'consumed' },
    { race: 'cleared-after-commit', sent: 'cleared-after-commit', status: 'consumed' },
    { race: 'coordinator', sent: 'following', status: 'deferred' },
  ]);
  assert.deepEqual(processing, ['following', 'normal', 'following']);
  assert.deepEqual(consumed, committed);
  assert.deepEqual(seen, [...ids, 'normal', 'committed', 'cleared-after-commit']);
} finally {
  messageQueue.stop();
  await db.close();
}
