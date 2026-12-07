import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });
const app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true }, verbose: false });
const neo = 'neo:10000000-0000-4000-8000-000000012115';
const worker = '10000000-0000-4000-8000-000000012116';
const caller = { source: 'internal', role: 'neo', sessionId: neo } as const;
const db = () => app.db.getDatabase();
const announced: number[] = [];
app.reactiveDb.on('change:work_delivery_inputs', () => announced.push(Date.now()));
const rows = () => db().prepare('SELECT message, json_extract(outcome, \'$.ref.id\') AS ref, json_extract(outcome, \'$.failure\') IS NOT NULL AS failed, change_seq AS changeSeq FROM work_delivery_inputs ORDER BY accepted_at, rowid').all() as { message: string; ref: string | null; failed: number; changeSeq: number | null }[];
const until = async (condition: () => boolean, label: string) => {
  const deadline = Date.now() + 15000;
  while (!condition() && Date.now() < deadline) await new Promise((done) => setTimeout(done, 25));
  assert(condition(), `${label}: ${JSON.stringify(rows())}`);
};
try {
  assert(![8399, 8499].includes(app.server.port));
  const columns = (db().prepare('PRAGMA table_info(work_delivery_inputs)').all() as { name: string }[]).map((column) => column.name);
  assert(columns.includes('change_seq'), 'startup migration adds change_seq');
  for (const id of [neo, worker]) await app.db.createSession({ id, title: 'Synthetic change position proof', workspacePath: run, createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  new NeoRepository(db()).reserveBinding({ sessionId: neo, kind: 'neo', projectId: null });
  const registry = app.sessionManager.getOperationRegistry();
  const send = (id: string, message: string) => invokeOperation(registry, 'work.send', { ref: { adapter: 'hyperneo', id }, notice: true, message }, caller);
  const replies = {
    delivered: await send(worker, 'Delivered instruction'),
    failed: await send('10000000-0000-4000-8000-00000000dead', 'Instruction to a missing worker'),
    second: await send(worker, 'Second delivered instruction'),
  };
  await until(() => rows().every((row) => row.ref !== null || row.failed === 1), 'every send settles');
  const observed = rows();
  assert.deepEqual(observed.map((row) => [row.message, row.changeSeq]), [
    ['Delivered instruction', 1],
    ['Instruction to a missing worker', null],
    ['Second delivered instruction', 2],
  ]);
  assert.equal(announced.length, 2, 'one change notice per delivered input');
  writeFileSync(join(run, 'evidence/observed.json'), `${JSON.stringify({ columns, replies, rows: observed, announced: announced.length }, null, 2)}\n`);
  console.log(JSON.stringify({ rows: observed, announced: announced.length }));
} finally {
  await app.cleanup();
}
