import { choiceCard } from '../../../packages/daemon/src/lib/neo/human-card.ts';
import { openDaemonCard } from '../../../packages/daemon/src/lib/neo/daemon-card-write.ts';
import { neoPlanSubject } from '../../../packages/daemon/src/lib/neo/todo-follow-up.ts';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import type { NeoTodo } from '../../../packages/shared/src/types/neo-ask.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { CodingPrLedgerRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-ledger.ts';
import { saveNeoPackPreference } from '../../../packages/daemon/src/lib/neo/preferences.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));

const config = getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') });
const root = 'neo:20000000-0000-4000-8000-000000000001';
const askId = 'breakdown-ask';
const planId = 'breakdown-plan';
const revision = 'a'.repeat(40);
const now = Date.now();
const line = { provider: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium' };
const place = { machine: 'verify-machine', folder: join(run, 'repo'), name: 'repo' };
const draft = {
  title: 'Implement expiry',
  doneWhen: 'Expired entries are discarded.',
  instruction: 'Preserve cache keys.',
  check: null,
  named: null,
};
const evidence = join(run, 'evidence');
await mkdir(evidence, { recursive: true });

async function withDaemon<T>(
  inspect: (
    store: NeoAskTodoRepository,
    db: Awaited<ReturnType<typeof createDaemonApp>>['db'],
    read: () => Promise<NeoTodo[]>,
    versions: () => number[],
    invoke: (name: string, input: unknown) => Promise<unknown>
  ) => Promise<T>
) {
  const app = await createDaemonApp({ config, verbose: false });
  assert.notEqual(app.server.port, 8399);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  const transport = new WebSocketClientTransport({
    createSocket: createLocalSocket,
    url: `ws://127.0.0.1:${app.server.port}/ws`,
  });
  try {
    await app.spaceRuntimeService.ready();
    await app.jobProcessor.stop();
    hub.registerTransport(transport);
    await transport.connect();
    return await inspect(
      new NeoAskTodoRepository(app.db.getDatabase()),
      app.db,
      async () => {
        const { entry } = await hub.request<{ entry: { todos: NeoTodo[] } }>('operation.invoke', {
          name: 'neo.matter.read',
          input: { matterId: askId },
        });
        return entry.todos;
      },
      () =>
        ['neo_matters', 'neo_todos', 'neo_todo_sessions'].map((table) =>
          app.reactiveDb.getTableVersion(table)
        ),
      (name, input) => hub.request('operation.invoke', { name, input })
    );
  } finally {
    try {
      await transport.close();
    } finally {
      await app.cleanup();
    }
  }
}

const jobId = await withDaemon(async (store, database, read, versions) => {
  const db = database.getDatabase();
  db.prepare(
    "INSERT INTO sessions(id,title,workspace_path,created_at,last_active_at,status,type,config,metadata) VALUES (?,'Synthetic Neo',?,'2026-11-03','2026-11-03','active','worker','{}','{}')"
  ).run(root, run);
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  store.openMatter({
    id: askId,
    projectId: null,
    sessionId: root,
    originMessageId: null,
    title: 'Implement the design',
    request: 'Implement after sign-off.',
    createdAt: now,
  });
  const repo = 'synthetic/design';
  saveNeoPackPreference(db, 'coding', { kind: 'global', key: '' }, 'watchedRepos', [repo], now);
  const ledger = new CodingPrLedgerRepository(db);
  ledger.replace(
    repo,
    [{ repo, number: 1, title: 'Design', branch: 'design', head: revision, state: 'approved_green', closedAt: null }],
    now
  );
  assert.equal(ledger.list()[0]?.head, revision);
  const check = { pack: 'coding', kind: 'pr_merged', params: { urls: [`https://github.com/${repo}/pull/1`] } };
  const plan = store.addTodo(planId, askId, { ...draft, check, plan: true, approvedAt: now }, now);
  assert.deepEqual((await read()).map(({ id }) => id), [planId]);
  const queue = () =>
    store.write('queueBreakdown', planId, revision, plan.updatedAt, 'Draft at this revision.', line, now);
  const beforeQueue = versions();
  assert.deepEqual((await Promise.all([queue(), queue()])).sort(), [false, true]);
  assert.deepEqual(versions(), beforeQueue.map((version) => version + 1), 'queue change events');
  const todos = await read();
  assert.equal(todos.length, 2);
  const job = todos.find(({ id }) => id !== planId);
  assert(job && !job.dependsOn?.length);
  assert.equal(job.state, 'todo');
  assert.deepEqual((await store.read('listLiveBreakdowns')).map(({ breakdown }) => breakdown), [
    { planId, revision },
  ]);
  return job.id;
});

const observed = await withDaemon(async (store, database, read, versions, invoke) => {
  const plan = store.getTodo(planId);
  assert(plan);
  assert.equal(
    await store.write('queueBreakdown', planId, revision, plan.updatedAt, 'Replay', line, now),
    false
  );
  assert.deepEqual((await store.read('listLiveBreakdowns')).map(({ id }) => id), [jobId]);
  const worker = { adapter: 'hyperneo' as const, id: 'fixture-worker' };
  new NeoTodoSessionRepository(database.getDatabase()).bind(jobId, worker, now);
  new NeoTodoSessionRepository(database.getDatabase()).create(planId, {
    verb: 'start',
    adapter: 'claude-desktop',
    place,
  });
  const build = { ...draft, id: 'build', dependsOn: [planId] };
  const verify = { ...draft, id: 'verify', title: 'Verify expiry', dependsOn: [planId, build.id] };
  const record = (steps: (typeof build)[], sender = worker) =>
    store.write('recordBreakdown', jobId, plan.updatedAt, sender, steps, line, now, null).then(Boolean);
  const reportedBuild = {
    ...build,
    breakdown: { planId, revision },
    plan: true,
    producesFollowUp: true,
  };
  const beforeReport = versions();
  assert.equal(await record([]), false, 'an empty report must leave the breakdown available');
  assert.equal((await read()).find(({ id }) => id === jobId)?.state, 'todo');
  assert.equal(await record([build, verify], { ...worker, id: 'another-worker' }), false);
  await assert.rejects(record([build, { ...verify, id: planId }]), /UNIQUE constraint/);
  assert.deepEqual(
    new Set((await read()).map(({ id }) => id)),
    new Set([planId, jobId])
  );
  assert.deepEqual(versions(), beforeReport, 'refusals and rollback publish no change events');
  assert.equal(await record([reportedBuild, verify]), true);
  const sessions = new NeoTodoSessionRepository(database.getDatabase());
  for (const id of [build.id, verify.id])
    assert.deepEqual(sessions.get(id), { verb: 'start', adapter: 'hyperneo', ...line, place }, id);
  const expected = beforeReport.map((version) => version + 1);
  assert.deepEqual(versions(), expected, 'report change events');
  assert.equal(await record([build, verify]), false);
  assert.deepEqual(versions(), expected, 'replayed report publishes no change events');
  const final = await read();
  assert.equal(final.length, 4);
  assert.equal(final.find(({ id }) => id === planId)?.state, 'todo');
  assert.equal(final.find(({ id }) => id === jobId)?.state, 'done');
  assert.deepEqual(final.find(({ id }) => id === build.id)?.dependsOn, [planId]);
  assert.deepEqual(final.find(({ id }) => id === verify.id)?.dependsOn, [planId, build.id]);
  store.updateTodo(plan, { state: 'blocked', blockedBy: 'held', hold: { heldAt: now } }, now);
  const removed = await invoke('neo.todo.remove', { todoId: verify.id, reason: 'Placeless.' });
  assert.equal((removed as { ok: boolean }).ok, true, JSON.stringify(removed));
  const restoreInput = {
    todoId: verify.id,
    instruction: draft.instruction,
    target: { verb: 'start', adapter: 'hyperneo', ...line, place },
  };
  const restored = await invoke('neo.todo.edit', restoreInput);
  assert.equal((restored as { ok: boolean }).ok, true, JSON.stringify(restored));
  const back = (await read()).find(({ id }) => id === verify.id);
  assert.equal(back?.state, 'todo');
  assert.equal(back?.reason, null);
  assert.deepEqual(sessions.get(verify.id), restoreInput.target);
  const steps = [store.getTodo(build.id)!, store.getTodo(verify.id)!];
  const card = openDaemonCard(store, 'signed', askId, {
    ...choiceCard('Approve these steps?', ['Approve']), cause: 'plan-signoff',
    todoId: planId, todos: steps.map(step => step.id), retireWhen: plan.check,
    subject: neoPlanSubject(plan, steps, revision),
  }, now);
  assert(store.answerQuestion(card, ['Approve'], 'button', now));
  const refused = await invoke('neo.todo.edit', { todoId: verify.id, instruction: 'Change scope.' });
  assert.match((refused as { reason: string }).reason, /^plan_step_signed/);
  const target = { verb: 'start', adapter: 'codex-desktop', provider: 'openai', model: 'gpt-5.4', effort: 'high' };
  const edited = await invoke('neo.todo.edit', { todoId: verify.id, target });
  assert.equal((edited as { ok: boolean }).ok, true, JSON.stringify(edited));
  assert.deepEqual(sessions.get(verify.id), { ...target, place });
  const detail = await invoke('neo.todo.read', { todoId: verify.id }) as {
    todo: NeoTodo;
    startConfiguration: { requestedModel: string; requestedEffort: string };
  };
  assert.equal(detail.startConfiguration.requestedModel, target.model);
  assert.equal(detail.startConfiguration.requestedEffort, target.effort);
  assert.equal(detail.todo.instruction, draft.instruction);
  assert.deepEqual(detail.todo.dependsOn, [planId, build.id]);
  assert.equal(detail.todo.startedAt, null);
  const closedAsk = store.openMatter({
    id: 'closed-ask',
    projectId: null,
    sessionId: root,
    originMessageId: null,
    title: 'Dropped design',
    request: 'A stored matter with an unfinished job.',
    createdAt: now,
  });
  const closedPlan = store.addTodo(
    'closed-plan',
    closedAsk.id,
    { ...draft, plan: true, approvedAt: now },
    now
  );
  assert.equal(
    await store.write(
      'queueBreakdown',
      closedPlan.id,
      revision,
      closedPlan.updatedAt,
      'Draft the dropped design.',
      line,
      now
    ),
    true
  );
  database
    .getDatabase()
    .prepare("UPDATE neo_matters SET status = 'dropped' WHERE id = ?")
    .run(closedAsk.id);
  const persistedStep = await store.read('getTodo', build.id);
  assert(persistedStep);
  const jobMetadata = [persistedStep.breakdown, persistedStep.plan, persistedStep.producesFollowUp];
  const liveJobs = await store.read('listLiveBreakdowns');
  assert.deepEqual(
    { jobMetadata, liveJobIds: liveJobs.map(({ id }) => id).sort() },
    { jobMetadata: [undefined, undefined, undefined], liveJobIds: [] }
  );
  return {
    jobsAfterRestart: 1,
    jobsAfterRecording: liveJobs.length,
    stepsRecorded: 2,
    queuedEdit: detail,
    stepPlace: place.folder,
    removedStepRestored: back.state,
    rollbackObserved: true,
    reactiveChangesObserved: true,
    publicTodos: final,
  };
});
assert.equal(observed.jobsAfterRecording, 0);
await writeFile(join(evidence, 'observed.json'), JSON.stringify(observed, null, 2));
console.log(JSON.stringify({ ...observed, publicTodos: observed.publicTodos.length }));
