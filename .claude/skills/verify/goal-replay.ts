import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { JobQueueRepository } from '../../../packages/daemon/src/storage/repositories/job-queue-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';

const run = resolve(process.argv.at(-1)!);
const dbPath = join(run, 'data/daemon.db');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(dbPath));
const script = fileURLToPath(new URL('./goal-create-prompt.ts', import.meta.url));
const seed = spawnSync(process.execPath, [...process.execArgv, script, ...process.argv.slice(2)], {stdio: 'inherit'});
assert.equal(seed.status, 0);
const {queued, created} = JSON.parse(readFileSync(join(run, 'evidence/goal-create-prompt.json'), 'utf8'));
assert(queued.receipt.id && created.askId);
const app = await createDaemonApp({config:{...getConfig({port:0, host:'127.0.0.1', dbPath, workspaceRoot:run}),disableWorktrees:true}, verbose:false});
try {
  const db = app.db.getDatabase();
  const jobs = new JobQueueRepository(db);
  const store = new NeoAskTodoRepository(db);
  const rows = () => store.listTodos(created.askId).filter(todo => todo.check?.params?.stepId === queued.receipt.id).map(todo => todo.id);
  const prior = rows();
  assert.equal(prior.length, queued.keep ? 1 : 0);
  const step = () => db.prepare('SELECT goal_id AS goalId, sink_ref AS sinkRef, handoff, outcome FROM goal_steps WHERE id = ?').get(queued.receipt.id) as Record<string,string>;
  const before = step();
  assert(before.goalId);
  assert.equal(before.sinkRef,queued.receipt.sinkRef);
  const replay = jobs.enqueue({queue:'goal.step.submit',payload:{goalId:before.goalId,stepId:queued.receipt.id},maxRetries:5});
  for (let i=0;i<150 && jobs.getJob(replay.id)?.status!=='completed';i++) await Bun.sleep(100);
  assert.equal(jobs.getJob(replay.id)?.status,'completed');
  const deliveries = db.prepare(`SELECT status FROM job_queue WHERE queue = 'goal.step.submit'
    AND json_extract(payload, '$.stepId') = ?`).all(queued.receipt.id);
  assert.equal(deliveries.length,3);
  assert(deliveries.every(row => row.status === 'completed'));
  assert.deepEqual(rows(),prior);
  assert.equal(step().sinkRef,before.sinkRef);
  if (!queued.keep) assert.deepEqual(step(),before);
  writeFileSync(join(run,'evidence/goal-replay.json'), JSON.stringify({deliveries,prior,after:rows(),before,receipt:step()}));
  console.log('PASS: third submission after restart, total matching todos:', rows().length);
} finally {
  await app.cleanup();
}
