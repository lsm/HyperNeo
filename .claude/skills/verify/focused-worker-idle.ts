import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { workerIdentity } from '../../../packages/shared/src/types/worker-identity.ts';
import { waitForSdkBodyCopy } from './wait-for-sdk-body-copy.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
assert(!existsSync(join(run, 'data/daemon.db')));
for (const dir of ['evidence', 'workspace']) mkdirSync(join(run, dir), { recursive: true });
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));

const root = 'neo:00000000-0000-4000-8000-000000012279';
const focused = '00000000-0000-4000-8000-000000012280';
const ordinary = '00000000-0000-4000-8000-000000012281';
const idleMinutes = 61;
const since = Date.now() - idleMinutes * 60_000;
const app = await createDaemonApp({
  config: {
    ...getConfig({
      port: 0,
      host: '127.0.0.1',
      dbPath: join(run, 'data/daemon.db'),
      workspaceRoot: join(run, 'workspace'),
    }),
    disableGoalProcessing: true,
    disableWorktrees: true,
  },
  verbose: false,
});

try {
  assert.notEqual(app.server.port, 8399);
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const db = app.db.getDatabase();
  await waitForSdkBodyCopy(db);
  for (const id of [root, focused, ordinary]) {
    await app.db.createSession({
      id,
      title: 'Synthetic idle session',
      workspacePath: join(run, 'workspace'),
      createdAt: new Date(since).toISOString(),
      lastActiveAt: new Date(since).toISOString(),
      status: 'active',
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
  }
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const todos = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  todos.openMatter({
    id: 'ask',
    projectId: null,
    sessionId: root,
    originMessageId: null,
    title: 'Synthetic discussion',
    request: 'Keep the discussion open',
    createdAt: since,
  });
  for (const [todoId, worker] of [
    ['focused', focused],
    ['ordinary', ordinary],
  ]) {
    const ref = { adapter: 'hyperneo' as const, id: worker };
    const todo = todos.addTodo(
      todoId,
      'ask',
      {
        title: todoId,
        doneWhen: 'Observed',
        check: null,
        instruction: null,
        named: null,
      },
      since
    );
    sessions.create(todoId, { verb: 'adopt', ref });
    sessions.recordRef(todoId, ref, since);
    todos.updateTodo(todo, { state: 'doing', startedAt: since }, since);
  }
  todos.focusMatter(
    'ask',
    {
      ...workerIdentity({ adapter: 'hyperneo', id: focused }, 'Focused discussion'),
      provider: 'claude',
      link: null,
    },
    since
  );

  const snapshot = async () => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['.claude/skills/verify/rpc.ts', 'neo.snapshot'],
      { env: { ...process.env, VERIFY_PORT: String(app.server.port) }, timeout: 15_000 }
    );
    const { reply } = JSON.parse(stdout) as { reply: { todoAsks: { todos: NeoTodo[] }[] } };
    return reply.todoAsks
      .flatMap(({ todos }) => todos)
      .filter(({ id }) => id === 'focused' || id === 'ordinary')
      .map(({ id, state, blockedBy }) => ({ id, state, blockedBy }))
      .sort((a, b) => a.id.localeCompare(b.id));
  };
  const before = await snapshot();
  assert.equal(before.length, 2);
  assert(before.every(({ state }) => state === 'doing'));
  const job = db
    .prepare(
      "UPDATE job_queue SET run_at=0 WHERE queue='neo.work.driver.refresh' AND status='pending' RETURNING id"
    )
    .get() as { id: string } | null;
  assert(job, 'scheduled refresh exists');
  await app.jobProcessor.tick();
  const deadline = Date.now() + 15_000;
  for (;;) {
    const row = db.prepare('SELECT status,error FROM job_queue WHERE id=?').get(job.id) as {
      status: string;
      error: string | null;
    };
    if (row.status === 'completed') break;
    assert(!['failed', 'dead'].includes(row.status), row.error ?? row.status);
    assert(Date.now() < deadline, 'scheduled refresh completed');
    await new Promise((done) => setTimeout(done, 10));
  }
  const after = await snapshot();
  const evidence = { idleMinutes, before, after };
  writeFileSync(join(run, 'evidence/focused-worker-idle.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
  assert.deepEqual(after, [
    { id: 'focused', state: 'doing', blockedBy: null },
    { id: 'ordinary', state: 'blocked', blockedBy: 'stalled' },
  ]);
} finally {
  await app.cleanup();
}
