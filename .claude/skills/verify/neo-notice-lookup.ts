import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { NeoSessionMessageRepository } from '../../../packages/daemon/src/storage/repositories/neo-session-message-repository.ts';

const mode = process.argv[2];
const run = resolve(process.argv.at(-1)!);
assert(['baseline', 'verify'].includes(mode));
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });
const app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true }, verbose: false });
try {
  assert(![8399, 8499].includes(app.server.port));
  await app.jobProcessor.stop();
  const db = app.db.getDatabase();
  const insert = db.prepare('INSERT INTO neo_session_messages (conversation_id, message_id, from_session, to_session, text, created_at, kind) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const count = 500000;
  db.transaction(() => {
    for (let i = 0; i < count; i++) insert.run('synthetic', `message-${i}`, `sender-${i % 10000}`, `recipient-${i % 1000}`, 'Synthetic message', '2026-01-01T00:00:00.000Z', 'session');
  })();
  const root = 'neo:notice-proof';
  const worker = '10000000-0000-4000-8000-000000008836';
  const repo = new NeoSessionMessageRepository(db);
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT message_id, conversation_id, sequence, from_session, from_name, to_session, to_name, text, created_at, kind FROM neo_session_messages WHERE from_session=? AND to_session=? LIMIT 1').all(worker, root);
  const timings = [];
  for (let i = 0; i < 3; i++) {
    const started = performance.now();
    assert.equal(repo.sentTo(worker, root), false);
    timings.push(performance.now() - started);
  }
  const registry = app.sessionManager.getOperationRegistry();
  const caller = { source: 'mcp', role: 'neo', sessionId: root } as const;
  const ref = { adapter: 'hyperneo', id: worker };
  const started = performance.now();
  const denied = await invokeOperation(registry, 'work.send', { ref, notice: true, message: 'Synthetic notice' }, caller);
  const operationMs = performance.now() - started;
  assert.match(JSON.stringify(denied), /todo_required/);
  insert.run('synthetic', 'matching-message', worker, root, 'Synthetic reply', '2026-01-01T00:00:00.000Z', 'session');
  assert.equal(repo.sentTo(worker, root), true);
  assert.equal(repo.sentTo(worker, 'different-recipient'), false);
  await app.db.createSession({ id: worker, title: 'Synthetic worker', workspacePath: run, createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  const allowed = await invokeOperation(registry, 'work.send', { ref, notice: true, message: 'Synthetic notice' }, caller);
  assert.match(JSON.stringify(allowed), /\"ok\":true/);
  const evidence = { count, plan, timings, operationMs, denied, allowed };
  writeFileSync(join(run, 'evidence/notice-lookup.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
  if (mode === 'verify') {
    assert.match(JSON.stringify(plan), /idx_neo_session_messages_sender_recipient/);
    assert(Math.max(...timings) < 15, 'Absent sender lookup exceeded 15 ms');
  }
} finally {
  await app.cleanup();
}
