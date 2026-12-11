import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import type { DbOp } from '../../../packages/daemon/src/storage/db-gateway/db-op.ts';

const [mode, directory] = process.argv.slice(2);
const run = resolve(directory);
assert.equal(mode, 'verify');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
const network = globalThis.fetch;
globalThis.fetch = (() => {
  throw new Error('External HTTP disabled');
}) as typeof fetch;
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const db = app.db.getDatabase();
const prepare = db.prepare.bind(db);
let mainSql = 0;
let watch = false;
db.prepare = ((sql: string) => {
  if (watch && /neo_todo_sessions/.test(sql)) mainSql++;
  return prepare(sql);
}) as typeof db.prepare;
const worker = { adapter: 'claude-desktop', id: 'synthetic-worker' };
const record = async (ref: typeof worker, value: unknown, now: number) => {
  watch = true;
  const changed = await app.db.gateway.run(
    {
      name: 'neo.workerStatusWrites',
      mode: 'write',
      run: () => {
        throw new Error('The writer must run in a DB worker');
      },
    } as DbOp<object, boolean>,
    { method: 'recordWorkerStatus', args: ['step', ref, { kind: 'completed', value }, now] }
  );
  watch = false;
  return changed;
};
const result: Record<string, unknown> = { runtimeCallersMoved: false };
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const columns = prepare('PRAGMA table_info(neo_todo_sessions)').all() as { name: string }[];
  assert(columns.some(({ name }) => name === 'live_since'));
  result.migrated = true;
  const store = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  store.openMatter({ id: 'ask', projectId: null, sessionId: 'neo', originMessageId: null, title: 'Synthetic', request: 'Synthetic', createdAt: 1 });
  store.addTodo('step', 'ask', { title: 'step', doneWhen: 'done', check: null, instruction: null, named: null }, 1);
  sessions.bind('step', worker, 10);
  sessions.recordStartedAt('step', 10);
  const seen = () => {
    const card = sessions.readCard('step');
    return { status: card?.liveStatus, since: card?.liveSince, check: sessions.readCardCheck('step') };
  };
  const running = { ok: true, value: { status: 'running', lastActivityAt: 20 } };
  assert.equal(await record(worker, running, 100), true);
  assert.equal(await record(worker, running, 200), false);
  assert.deepEqual(seen(), { status: 'running', since: 100, check: { checkedAt: 200, unchecked: false } });
  result.sameStatusKeepsTime = seen();
  await record(worker, { ok: true, value: { status: 'done', lastActivityAt: 40, lastReplyAt: 40 } }, 300);
  assert.deepEqual(seen().since, 300);
  result.changedStatusMovesTime = seen();
  await record(worker, { ok: false, reason: 'busy', detail: '' }, 400);
  assert.deepEqual(seen(), { status: 'done', since: 300, check: { checkedAt: 400, unchecked: true } });
  result.failedReadIsUnknown = seen();
  await record({ ...worker, id: 'other' }, running, 500);
  assert.equal(seen().check?.checkedAt, 400);
  result.otherWorkerWritesNothing = true;
  assert.equal(mainSql, 0);
  result.mainSql = mainSql;
  result.verified = true;
} finally {
  db.prepare = prepare;
  await app.cleanup();
  globalThis.fetch = network;
  writeFileSync(join(run, 'evidence/neo-worker-status-build.json'), JSON.stringify(result, null, 2));
}
