import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import type { NeoConversationTimelinePage } from '@hyperneo/shared/types/neo-conversation-timeline';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { isOperationAdmitted } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { subscribeToStructuredLogs } from '../../../packages/daemon/src/lib/logger.ts';
import { isSqliteBusyError } from '../../../packages/daemon/src/storage/busy-retry.ts';
import { gatewayFor } from '../../../packages/daemon/src/storage/db-gateway/db-gateway.ts';
import {
  DevicePairingRepository,
  enrollLocalDevice,
} from '../../../packages/daemon/src/storage/repositories/device-pairing-repository.ts';
import { NeoMatterRepository } from '../../../packages/daemon/src/storage/repositories/neo-matter-repository.ts';
import { NeoConversationReader } from '../../../packages/daemon/src/storage/repositories/neo-conversation-reader.ts';
import { neoTimelinePageReads } from '../../../packages/daemon/src/storage/repositories/neo-timeline-page.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { seedTimelineMedia } from '../../../packages/daemon/tests/unit/4-space-storage/storage/neo-timeline-media-fixture.ts';
import {
  seedTimelineProjections,
  timelineConversationId as conversationId,
  timelineId,
  timelineTime,
} from '../../../packages/daemon/tests/unit/4-space-storage/storage/neo-timeline-projection-fixture.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o755);
const size = Number(process.argv[2]);
assert(size === 10_000 || size === 100_000);
const variant = process.argv[3];
assert(variant === 'before' || variant === 'after');
const foreign = '20000000-0000-4000-8000-000000000001';
const dbPath = join(run, 'data/daemon.db');
const warmups = 20;
const samples = 200;
const name = 'neo.conversation.timeline.read';
const p95 = (times: number[]) =>
  times.toSorted((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1];

function seedHistory(db: Database) {
  seedTimelineProjections(db);
  db.run('DELETE FROM neo_conversation_asks');
  seedTimelineMedia(db);
  db.run(
    `UPDATE neo_conversation_asks
    SET payload_json = json_set(payload_json, '$.replyTo', json_object('kind', 'todo', 'id', 'todo'))
    WHERE request_id = ?`,
    timelineId(64)
  );
  db.run(
    "UPDATE sdk_messages SET sdk_uuid = ?1, sdk_message = json_set(sdk_message, '$.uuid', ?1) WHERE id = 'sdk-4'",
    timelineId(64)
  );
  db.run(
    `INSERT INTO neo_front_inputs (conversation_id, message_id, eligible, owner, failure_reason)
    VALUES (?, ?, 1, 'neo', 'Synthetic failure')`,
    conversationId,
    timelineId(64)
  );
  const numbers = `WITH RECURSIVE numbers(n) AS (SELECT ?2 UNION ALL SELECT n+1 FROM numbers WHERE n < ?3)`;
  db.run(
    `${numbers} INSERT INTO neo_conversation_asks (sequence, conversation_id, request_id, payload_json, created_at)
    SELECT n, ?1, id, json_object('conversationId', ?1, 'requestId', id,
      'content', 'Synthetic ask', 'askOrigin', json_object('sessionId', 'neo:' || ?1, 'messageId', id)),
      strftime('%Y-%m-%dT%H:%M:%fZ', (?4 + n) / 1000.0, 'unixepoch')
    FROM (SELECT n, printf('10000000-0000-4000-8000-%012d', n) AS id FROM numbers)`,
    conversationId,
    81,
    size + 10,
    Date.UTC(2029, 0, 1)
  );
  db.run(
    `${numbers} INSERT INTO neo_publications
    SELECT n, ?1, id, json_object('conversationId', ?1, 'publicationId', id, 'verbatim', json('true'),
      'fullText', 'Synthetic reply', 'replyTo', json_array(id)),
      strftime('%Y-%m-%dT%H:%M:%fZ', (?4 + n) / 1000.0, 'unixepoch')
    FROM (SELECT n, printf('10000000-0000-4000-8000-%012d', n) AS id FROM numbers)`,
    conversationId,
    81,
    size + 78,
    Date.UTC(2029, 0, 1)
  );
  const eligible = size === 10_000 ? 16 : 31;
  db.run(
    `${numbers} INSERT INTO neo_questions
    (id, session_id, kind, text, answer, created_at, answered_at, answered_by)
    SELECT printf('q-%06d', n), CASE WHEN n = 2 THEN 'worker'
      WHEN n <= ?4 THEN 'neo:' || ?1 ELSE 'neo:' || ?5 END,
      'reply', 'Synthetic answer', '"Answer"', 0,
      CASE WHEN n <= ?4 THEN ?6 - n * 6 ELSE ?6 + n END, 'chat' FROM numbers`,
    conversationId,
    1,
    size - 1,
    eligible,
    foreign,
    Date.UTC(2030, 0, 1) + 69
  );
  db.run(
    `UPDATE neo_questions SET matter_id = 'matter', session_id = NULL, kind = 'start',
    answer = '"todo"', todos = '["todo"]', answered_by = 'button', answered_at = ?
    WHERE id = 'question'`,
    Date.parse(timelineTime(69))
  );
}

const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath }),
    disableWorktrees: true,
    sqlQueryObservability: {
      slowThresholdMs: 0,
      summaryIntervalMs: 0,
      maxQueryGroups: 500,
      summaryQueryLimit: 1,
    },
  },
  verbose: false,
});
const transports: WebSocketClientTransport[] = [];
async function connect(credential: string) {
  const transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    createSocket: (url) =>
      new WebSocket(url, { headers: { authorization: `Bearer ${credential}` } }),
  });
  transports.push(transport);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  hub.registerTransport(transport);
  await transport.connect();
  return hub;
}

const historyTimes: number[] = [];
let previewReads = 0;
const unsubscribe = subscribeToStructuredLogs(({ metadata }) => {
  if (metadata.event !== 'slow' || typeof metadata.normalizedSql !== 'string') return;
  if (metadata.normalizedSql.startsWith('with recursive current_conversation as materialized')) {
    assert.equal(typeof metadata.durationMs, 'number');
    historyTimes.push(metadata.durationMs as number);
  }
  if (/^SELECT \* FROM artifact_files WHERE artifact_id = /i.test(metadata.normalizedSql))
    previewReads++;
});

try {
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const db = app.db.getDatabase();
  db.transaction(() => {
    db.run('INSERT INTO neo_conversation VALUES (1, ?, 0)', conversationId);
    seedHistory(db);
  }, 'immediate')();
  const local = randomBytes(32).toString('base64url');
  await gatewayFor(db).run(enrollLocalDevice, { credential: local, now: Date.now() });
  const hub = await connect(local);
  type Input = Parameters<NeoConversationReader['readTimeline']>[0];
  const invoke = (input: Input = { conversationId }, caller = hub) =>
    caller.request<NeoConversationTimelinePage>('operation.invoke', { name, input });
  const operation = app.sessionManager.getOperationRegistry().get(name);
  assert(operation);
  assert.equal(isOperationAdmitted(operation, { source: 'mcp', role: 'neo' }), false);
  assert.equal(
    isOperationAdmitted(operation, {
      source: 'rpc',
      principal: 'local',
      device: { deviceId: 'relay', kind: 'relay' },
    }),
    false
  );
  const pairing = new DevicePairingRepository(db);
  const code = pairing.createCode('human', 'Synthetic phone', true, Date.now());
  const paired = pairing.redeem(code.code, 'Synthetic phone', Date.now());
  assert(paired);
  const pairedHub = await connect(paired.credential);
  const page = await invoke();
  assert.deepEqual(await invoke({ conversationId }, pairedHub), page);
  assert.deepEqual(await invoke({ conversationId: foreign }), {
    conversationId: foreign,
    rows: [],
    firstCursor: null,
    lastCursor: null,
    hasMore: false,
  });
  await assert.rejects(
    invoke({ conversationId: foreign, cursor: page.firstCursor! }),
    /Invalid timeline cursor/
  );
  const all = await invoke({ conversationId, limit: 100 });
  const preceding = await invoke({ conversationId, cursor: all.firstCursor! });
  const snapshot = new NeoMatterRepository(db).snapshot(undefined, 20, false, undefined, [], {
    id: conversationId,
    readAnswers: true,
  });
  const cards = [...preceding.rows, ...all.rows].flatMap((row) =>
    row.kind === 'answer' ? [row.answer] : []
  );
  assert.deepEqual(cards, JSON.parse(JSON.stringify(snapshot.answeredCards)));
  assert.equal(cards.length, size === 10_000 ? 17 : 30);
  assert.deepEqual(cards.at(-1)?.picked, [{ value: 'Saved todo title' }]);
  const reader = new NeoConversationReader(db);
  const caller = { source: 'rpc', principal: 'local' } as const;
  assert.deepEqual(
    all,
    JSON.parse(JSON.stringify(await reader.readTimeline({ conversationId, limit: 100 }, caller)))
  );
  const media = all.rows.find((row) => row.kind === 'human' && row.stableId === 64);
  assert(media?.kind === 'human');
  assert.equal(media.ask.previewContext?.displayName, 'Current title');
  assert.equal(media.ask.replyTo?.excerpt, 'Saved todo title');
  assert.deepEqual(media.ask.delivery, { state: 'failed', reason: 'Synthetic failure' });
  assert.equal(media.ask.videoAttachments?.length, 3);
  const older = {
    conversationId,
    cursor: (await invoke({ conversationId, limit: 1 })).firstCursor!,
  };
  const forward = {
    conversationId,
    direction: 'forward' as const,
    cursor: (await invoke({ conversationId, limit: 21 })).firstCursor!,
  };
  assert.deepEqual((await invoke(forward)).rows, page.rows);

  const modes = [
    { direction: 'initial', input: { conversationId } },
    { direction: 'older', input: older },
    { direction: 'forward', input: forward },
  ];
  const pages: Record<string, NeoConversationTimelinePage> = {};
  const plans: Record<string, string[]> = {};
  for (const { direction, input } of modes) {
    pages[direction] = await invoke(input);
    const explain = new neoTimelinePageReads.Repository({
      prepare(sql: string) {
        return {
          all(...args: (string | number | null)[]) {
            plans[direction] = (
              db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]
            ).map(({ detail }) => detail);
            return db.prepare(sql).all(...args);
          },
        };
      },
    } as unknown as Database);
    explain.page(input, true);
    const answerIndex =
      variant === 'before' ? 'idx_neo_questions_recent_answers' : 'idx_neo_questions_answer_scope';
    for (const index of [
      answerIndex,
      'idx_neo_conversation_asks_chronology',
      'idx_neo_publications_chronology',
    ]) {
      assert(
        plans[direction].some((step) => step.includes(index)),
        `${direction}: ${index}`
      );
    }
    assert.equal(
      plans[direction].some((step) => step.includes('idx_neo_publications_replies')),
      variant === 'before'
    );
    if (variant === 'after') {
      assert.equal(
        plans[direction].filter((step) => step.includes(`${answerIndex} (scope=?`)).length,
        2
      );
    }
  }

  const results = [];
  const writer = new Database(dbPath);
  try {
    writer.run('CREATE TABLE synthetic_writer (n INTEGER)');
    writer.run('INSERT INTO synthetic_writer VALUES (0)');
    const write = writer.prepare('UPDATE synthetic_writer SET n = n + 1');
    for (const writing of [false, true]) {
      for (const { direction, input } of modes) {
        let writes = 0;
        let busyWrites = 0;
        let writerError: unknown;
        const timer = writing
          ? setInterval(() => {
              try {
                write.run();
                writes++;
              } catch (error) {
                if (isSqliteBusyError(error)) busyWrites++;
                else writerError = error;
              }
            }, 10)
          : undefined;
        try {
          for (let n = 0; n < warmups; n++) await invoke(input);
          const historyOffset = historyTimes.length;
          const previewOffset = previewReads;
          const rpcTimes: number[] = [];
          let expectedPreviewReads = 0;
          for (let n = 0; n < samples; n++) {
            const before = historyTimes.length;
            const start = performance.now();
            const response = await invoke(input);
            rpcTimes.push(performance.now() - start);
            assert.equal(historyTimes.length - before, 1, `SQL count on ${direction} page ${n}`);
            assert.deepEqual(response, pages[direction], `payload on ${direction} page ${n}`);
            expectedPreviewReads += response.rows.filter(
              (row) => row.kind === 'human' && row.ask.previewContext
            ).length;
          }
          assert.equal(previewReads - previewOffset, expectedPreviewReads);
          assert(expectedPreviewReads > 0, `${direction} must include preview lookups`);
          assert.equal(writerError, undefined);
          assert(!writing || writes > 0);
          const result = {
            direction,
            writing,
            writes,
            busyWrites,
            samples,
            warmups,
            historyStatements: historyTimes.length - historyOffset,
            previewReads: expectedPreviewReads,
            rpcP95Ms: p95(rpcTimes),
            historyP95Ms: p95(historyTimes.slice(historyOffset)),
          };
          results.push(result);
          console.log(JSON.stringify({ variant, size, ...result }));
        } finally {
          clearInterval(timer);
        }
      }
    }
  } finally {
    writer.close();
  }
  mkdirSync(join(run, 'evidence'));
  writeFileSync(
    join(run, 'evidence/neo-timeline-rpc.json'),
    JSON.stringify(
      {
        runner: { platform: process.platform, arch: process.arch, vcpus: availableParallelism() },
        size,
        variant,
        plans,
        results,
        pages,
      },
      null,
      2
    )
  );
} finally {
  unsubscribe();
  await Promise.all(transports.map((transport) => transport.close()));
  await app.cleanup();
}
console.log('Proof exit: 0');
