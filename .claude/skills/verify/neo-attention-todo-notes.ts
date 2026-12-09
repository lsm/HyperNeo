process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { recordWorkerStarted } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const dir of ['workspace', 'bin', 'evidence']) mkdirSync(join(run, dir), { recursive: true });
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));
process.env.PATH = join(run, 'bin') + ':' + process.env.PATH;
globalThis.fetch = (() => {
  throw new Error('External HTTP is disabled');
}) as typeof fetch;
const HOUR = 3_600_000;
const at = Date.now();
const realNow = Date.now;
let clock = at;
Date.now = () => clock;
const evidence: Record<string, unknown> = { checks: [] };
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let service: ReturnType<typeof createNeoService> | undefined;
try {
  app = await createDaemonApp({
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
  });
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  service = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
  const db = app.db.getDatabase();
  const root = 'neo:00000000-0000-4000-8000-00000000a771';
  db.prepare(
    'INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(
    root,
    'Synthetic Neo',
    'general',
    join(run, 'workspace'),
    new Date(at).toISOString(),
    new Date(at).toISOString(),
    'active',
    '{}',
    '{}'
  );
  db.prepare("INSERT INTO neo_session_bindings (session_id, kind) VALUES (?, 'neo')").run(root);
  const { todos, todoSessions } = service;
  todos.openMatter({
    id: 'ask',
    sessionId: root,
    projectId: null,
    originMessageId: null,
    title: 'Synthetic ask',
    request: 'Synthetic work',
    createdAt: at,
  });
  const add = (id: string, change: Record<string, unknown> = {}) =>
    todos.addTodo(
      id,
      'ask',
      {
        title: id,
        doneWhen: 'Observed',
        check: null,
        named: null,
        instruction: 'Do the synthetic step.',
        approvedAt: at,
        dependsOn: [],
        ...change,
      },
      at
    );
  const queued = (queue: 'mailbox' | 'neo_notes') =>
    (
      db
        .prepare(
          `SELECT json_extract(payload, '$.message.message.content') AS text
             FROM job_queue WHERE queue = ?
              AND json_extract(payload, '$.to.sessionId') = ? ORDER BY created_at, rowid`
        )
        .all(queue, root) as { text: string }[]
    ).map((row) => String(row.text));
  const warn = (message: string, error: unknown) => {
    throw new Error(`${message}: ${String(error)}`);
  };
  const pass = async (name: string, hours: number, act: () => Promise<unknown>) => {
    clock = at + hours * HOUR;
    await act();
    await act();
    const told = { wakes: queued('mailbox'), digest: queued('neo_notes') };
    (evidence.checks as unknown[]).push({ name, hours, ...told });
    return told;
  };

  add('unapproved-step', { approvedAt: null });
  todos.openMatter({
    id: 'finished-ask',
    sessionId: root,
    projectId: null,
    originMessageId: null,
    title: 'Finished ask',
    request: 'Synthetic work',
    createdAt: at,
  });
  todos.addTodo(
    'confirmed-step',
    'finished-ask',
    {
      title: 'confirmed-step',
      doneWhen: 'Observed',
      named: null,
      approvedAt: at,
      dependsOn: [],
      instruction: null,
      check: { pack: 'core', kind: 'human_confirmed', params: { questionId: 'confirm' } },
    },
    at
  );
  todos.askQuestion(
    'confirm',
    'finished-ask',
    {
      text: 'Is the synthetic step done?',
      kind: 'yesno',
      options: null,
      multiple: false,
      noLabel: 'No',
      yesLabel: 'Yes',
      todoId: 'confirmed-step',
    },
    at
  );
  todos.answerQuestion(todos.getQuestion('confirm')!, 'yes', 'button', at);
  const interrupted = add('interrupted-step');
  todoSessions.create(interrupted.id, { verb: 'start', adapter: 'hyperneo' } as never);
  todos.claimStart(interrupted, at);

  const runner = await pass('the runner checks the answer and recovers the start', 0, async () => {
    await service!.todoRunner.checkNow({ questionId: 'confirm' }, warn);
    await service!.todoRunner.refresh(warn);
  });
  assert.equal(todos.getTodo('confirmed-step')?.state, 'done');
  assert.deepEqual(
    [todos.getTodo('interrupted-step')?.state, todos.getTodo('interrupted-step')?.blockedBy],
    ['blocked', 'failure']
  );
  assert.deepEqual(runner, { wakes: [], digest: [] }, 'the runner itself sends Neo nothing');

  const finished = '- Ask "Finished ask" (finished-ask): all todos are finished';
  const driver = await pass('two driver refreshes after the last todo finished', 0, () =>
    service!.refreshDriverWork()
  );
  assert.deepEqual(driver, { wakes: [], digest: [] }, 'driver refresh sends no standalone wake');

  const unapproved =
    'Todo "unapproved-step" (unapproved-step) cannot start: it was not approved. Review it with neo.todo.read.';
  const first = await pass('two sweeps at the start', 0, () => service!.sweepPacks());
  assert.equal(first.wakes.length, 1, 'the finished ask and the failed start share one list');
  assert(first.wakes[0]!.startsWith('# Neo attention round'));
  assert(first.wakes[0]!.includes(finished));
  assert(first.wakes[0]!.includes('- Todo "interrupted-step" (interrupted-step): it failed ('));
  assert.equal(first.wakes[0]!.split(unapproved).length - 1, 1, 'the unapproved todo is one P3 line');
  assert(![...first.wakes, ...first.digest].some((text) => text.includes('confirmed-step')));

  todos.updateTodo(todos.getTodo('interrupted-step')!, { state: 'removed', reason: 'Synthetic' }, at);
  const later = await pass('two sweeps a day later', 24, () => service!.sweepPacks());
  assert.equal(later.wakes.length, 2, 'the finished ask returns on the next list');
  assert(later.wakes[1]!.includes(finished));
  assert.equal(later.wakes[1]!.split(unapproved).length - 1, 1, 'one more P3 line a day later');
  assert(!later.wakes[1]!.includes('interrupted-step'));

  const release = add('finished-worker-release');
  todos.updateTodo(release, { state: 'done', finishedAt: clock }, clock);
  const ref = { adapter: 'synthetic-unavailable', id: 'finished-worker' };
  todoSessions.create(release.id, { verb: 'adopt', ref });
  todoSessions.recordRef(release.id, ref, clock);
  recordWorkerStarted(db, ref);
  todoSessions.recordReleasePending(release.id, {
    code: 'archive_refused',
    reason: 'The synthetic adapter is unavailable.',
    since: at,
    at: clock,
    notified: false,
  });
  const releaseText = 'has been pending release for 24 hours';
  const heldRelease = await pass('finished worker release warning waits for a round', 24, () =>
    service!.todoRunner.refresh(warn)
  );
  assert.equal(heldRelease.wakes.length, 2, 'refresh does not send a standalone wake');
  assert.equal(heldRelease.digest.filter((text) => text.includes(releaseText)).length, 1);
  const round = await pass('the sweep sends the release warning once', 24, () => service!.sweepPacks());
  assert.equal(round.wakes.length, 3);
  assert.match(round.wakes[2]!, /# Neo attention round[\s\S]*## P2[\s\S]*has been pending release for 24 hours/);
  const replay = await pass('refresh and sweep do not resend the warning', 24, async () => {
    await service!.todoRunner.refresh(warn);
    await service!.sweepPacks();
  });
  assert.equal(replay.wakes.filter((text) => text.includes(releaseText)).length, 1);
  evidence.passed = true;
  console.log('PASS');
} catch (error) {
  evidence.error = String(error);
  throw error;
} finally {
  await service?.dispose();
  await app?.cleanup();
  Date.now = realNow;
  writeFileSync(
    join(run, 'evidence/neo-attention-todo-notes.json'),
    JSON.stringify(evidence, null, 2)
  );
}
