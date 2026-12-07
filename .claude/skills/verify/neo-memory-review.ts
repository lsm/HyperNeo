import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { NeoConversationAskRepository } from '../../../packages/daemon/src/storage/repositories/neo-conversation-ask-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { SessionScheduleRepository } from '../../../packages/daemon/src/storage/repositories/session-schedule-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
mkdirSync(join(run, 'evidence'));
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o755);

const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
  },
  verbose: false,
});
const originalNow = Date.now;
const evidence: unknown[] = [];
try {
  assert(app.server.port > 0 && app.server.port !== 8399);
  await app.spaceRuntimeService?.ready();
  await app.jobProcessor.stop();
  const db = app.db.getDatabase();
  const conversation = crypto.randomUUID();
  const root = `neo:${conversation}`;
  const first = Date.parse('2031-12-03T08:00:00Z');
  const interval = 15 * 60_000;
  const day = 24 * 60 * 60_000;
  let now = first - 2 * interval;
  Date.now = () => now;
  await app.db.createSession({
    id: root,
    title: 'Synthetic Neo',
    workspacePath: run,
    createdAt: new Date(now).toISOString(),
    lastActiveAt: new Date(now).toISOString(),
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: {
      messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0,
    },
  });
  assert(new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null }));
  await app.internalEventBus.publish('neo.changed', {});
  const schedules = new SessionScheduleRepository(db);
  const schedule = () => {
    const row = schedules.getBySource('memory_review', root);
    assert(row?.note);
    return { row, note: JSON.parse(row.note) };
  };
  const turns = () => db.prepare(`SELECT json_extract(sdk_message, '$.message.content') AS message FROM sdk_messages
    WHERE session_id = ? AND message_type = 'user' AND sdk_message LIKE '%Nightly review: tidy memories%'
    ORDER BY seq`).all(root) as { message: string }[];
  const check = async (at: number, expected: string, count: number) => {
    now = at;
    const jobId = schedule().row.pendingJobId;
    assert(jobId);
    assert.equal(db.prepare("UPDATE job_queue SET run_at = 0 WHERE id = ? AND status = 'pending'").run(jobId).changes, 1);
    let claimed = 0;
    for (let i = 0; i < 3; i++) {
      claimed += await app.jobProcessor.tick();
      await app.jobProcessor.stop();
    }
    const { row, note } = schedule();
    const messages = turns();
    evidence.push({ claimed, expected, outcome: row.lastOutcome, persistedTurns: messages.length, note });
    assert.equal(row.lastOutcome, expected);
    assert.equal(messages.length, count);
    return { note, text: messages.at(-1)?.message ?? '' };
  };

  const inputs = new NeoConversationAskRepository(db);
  for (let i = 1; i <= 2; i++) {
    const id = crypto.randomUUID();
    assert(inputs.append({
      conversationId: conversation, requestId: id, askOrigin: { sessionId: root, messageId: id },
      content: `Synthetic human message ${i}`,
    }).accepted);
  }
  db.prepare(`INSERT INTO neo_matters (id, session_id, title, request, status, created_at, updated_at)
    VALUES ('fixture', ?, 'Synthetic work', '', 'open', ?, ?)`).run(root, now, now);
  const todo = db.prepare(`INSERT INTO neo_todos
    (id, matter_id, position, title, state, done_when, instruction, created_at, updated_at, finished_at)
    VALUES (?, 'fixture', ?, ?, 'done', '', '', ?, ?, ?)`);
  const addTodo = (i: number) => todo.run(`todo-${i}`, i, `Finished fixture ${i}`, now, now, now);
  addTodo(1);
  addTodo(2);
  db.prepare(`INSERT INTO neo_questions
    (id, session_id, text, kind, state, answer, answered_by, created_at, answered_at)
    VALUES ('card', ?, 'Keep this setting?', 'reply', 'answered', '"Keep it"', 'button', ?, ?)`)
    .run(root, now, now);

  await check(first - interval, 'skipped_not_due', 0);
  const firstReview = await check(first, 'fired', 1);
  assert.match(firstReview.text, /Synthetic human message 2/);
  assert.match(firstReview.text, /Finished fixture 2/);
  assert.match(firstReview.text, /Keep this setting\?.*Keep it/);
  assert.equal(firstReview.note.lastRunAt, null);
  assert.equal(firstReview.note.lastAskSequence, 0);
  assert.deepEqual(firstReview.note.pending, { lastRunAt: first, lastAskSequence: 2 });

  const done = async (sessionId: string) => {
    const handler = createOperationMcpHandler(
      () => app.sessionManager.getOperationRegistry(),
      () => ({ role: 'neo', sessionId })
    );
    return JSON.parse((await handler({ name: 'memory.review.done' })).content[0].text);
  };
  const denied = await done('neo:not-root');
  assert.equal(denied.accepted, false);
  assert.match(denied.reason, /^memory_not_authorized\b/);
  assert.deepEqual(schedule().note, firstReview.note);
  assert.deepEqual(await done(root), { accepted: true });
  const completed = { ...firstReview.note, ...firstReview.note.pending, pending: null };
  assert.deepEqual(schedule().note, completed);
  evidence.push({ completion: completed, unauthorizedReason: denied.reason });

  now = first + 1;
  for (let i = 3; i <= 7; i++) addTodo(i);
  await check(first + interval, 'skipped_not_due', 1);
  const second = await check(first + day, 'fired', 2);
  assert.match(second.text, /Finished todos since the last review \(5\)/);
  assert.match(second.text, /Finished fixture 7/);
  assert.doesNotMatch(second.text, /Keep this setting|Finished fixture 2|Synthetic human message/);
  assert.deepEqual(second.note.pending, { lastRunAt: first + day, lastAskSequence: 2 });
  const retried = await check(first + 2 * day, 'fired', 3);
  assert.equal(retried.note.lastRunAt, first);
  assert.equal(retried.note.pending.lastRunAt, first + 2 * day);
  assert.equal(retried.text, second.text);
  console.log('Passed 5 scheduler checks. Persisted 3 review turns. One MCP completion advanced the cutoff.');
} finally {
  Date.now = originalNow;
  try {
    await app.cleanup();
  } finally {
    writeFileSync(join(run, 'evidence', 'nightly-review.json'), JSON.stringify(evidence, null, 2));
  }
}
