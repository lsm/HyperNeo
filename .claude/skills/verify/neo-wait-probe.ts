import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { WorkAdapter, WorkStatus } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { DaemonExtensions } from '../../../packages/daemon/src/lib/extensions/contract.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import type { OperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { SessionScheduler } from '../../../packages/daemon/src/lib/scheduler/session-schedules.ts';
import {
  JobQueueProcessor,
  type JobHandler,
} from '../../../packages/daemon/src/storage/job-queue-processor.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import type { NeoAskEntry } from '../../../packages/shared/src/types/neo-ask.ts';
import type { SessionSchedule } from '../../../packages/shared/src/types/session-schedule.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const dbPath = join(run, 'data/daemon.db');
assert(!existsSync(dbPath));
mkdirSync(join(run, 'evidence'), { recursive: true });
copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin/gh'));

const jobs = new Map<string, JobHandler>();
let driverProcessor: JobQueueProcessor | undefined;
const register = JobQueueProcessor.prototype.register;
JobQueueProcessor.prototype.register = function (queue, handler, options) {
  jobs.set(queue, handler);
  if (queue === 'neo.work.driver.refresh') driverProcessor = this;
  return register.call(this, queue, handler, options);
};
const readFacts = SessionScheduler.prototype.facts;
let reminderReads = 0;
SessionScheduler.prototype.facts = function (schedule) {
  if (schedule.sourceKind === 'reminder') reminderReads++;
  return readFacts.call(this, schedule);
};
const ref = { adapter: 'codex-desktop', id: 'synthetic-thread' };
const submitted: string[] = [];
let status: WorkStatus = 'done';
let archived = false;
let stops = 0;
const adapter: WorkAdapter = {
  id: ref.adapter,
  capabilities: ['send', 'status', 'stop'],
  find: () => [],
  status: async (target) => ({
    ok: true,
    value: {
      ref: target,
      title: 'Synthetic thread',
      place: { machine: 'local', name: 'synthetic' },
      status,
      ...(archived ? { archived: true } : {}),
      lastActivityAt: 1,
    },
  }),
  stop: async () => {
    if (status !== 'running') return { ok: true, value: { stopped: false } };
    stops++;
    status = 'stopped';
    return { ok: true, value: { stopped: true } };
  },
  send: async (_target, message) => {
    submitted.push(message);
    return { ok: true, value: { delivered: true } };
  },
};
const extensions = DaemonExtensions.prototype.adapters;
DaemonExtensions.prototype.adapters = function (host) {
  return [adapter, ...extensions.call(this, host)];
};
const clock = Date.now;
const fetch = globalThis.fetch;
globalThis.fetch = (() => {
  throw new Error('External HTTP disabled');
}) as typeof globalThis.fetch;
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let transport: WebSocketClientTransport | undefined;
const steps: Record<string, unknown> = {};

try {
  const daemon = await createDaemonApp({
    config: {
      ...getConfig({ port: 0, host: '127.0.0.1', dbPath, workspaceRoot: run }),
      disableWorktrees: true,
    },
    verbose: false,
  });
  app = daemon;
  assert.notEqual(daemon.server.port, 8399);
  await daemon.spaceRuntimeService?.ready();
  await daemon.jobProcessor.stop();
  await driverProcessor?.stop();
  const fireJob = jobs.get('sessionSchedule.fire');
  const deliverJob = jobs.get('worker_input');
  assert(fireJob && deliverJob);
  const hub = new MessageHub({ defaultSessionId: 'global' });
  transport = new WebSocketClientTransport({
    createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
    url: `ws://127.0.0.1:${daemon.server.port}/ws`,
    autoReconnect: false,
  });
  hub.registerTransport(transport);
  await transport.connect();
  const call = <T>(name: string, input: unknown) =>
    hub.request<T>('operation.invoke', { name, input });
  const db = daemon.db.getDatabase();
  const root = 'neo:10000000-0000-4000-8000-000000012476';
  const timestamp = new Date().toISOString();
  await daemon.db.createSession({
    id: root,
    title: 'Synthetic Neo',
    workspacePath: run,
    createdAt: timestamp,
    lastActiveAt: timestamp,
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
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const todos = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  const askId = 'probe-ask';
  const todoId = 'probe-todo';
  todos.openMatter({
    id: askId,
    sessionId: root,
    projectId: null,
    originMessageId: null,
    title: 'Synthetic queue',
    request: 'Wait until idle',
    createdAt: 1,
  });
  const todo = todos.addTodo(
    todoId,
    askId,
    {
      title: 'Drain the queue',
      doneWhen: 'Queue is idle',
      instruction: 'Watch the queue',
      check: null,
      named: null,
      approvedAt: 1,
    },
    1
  );
  todos.updateTodo(todo, { state: 'doing', startedAt: 2 }, 2);
  sessions.create(todoId, { verb: 'send', ref });
  const ask = 'Check whether the queue is idle. Report only if idle. Change nothing.';
  const every = 10;
  let now = clock();
  Date.now = () => now;
  const wait = (reviewAt: number, prompt = ask) =>
    call<{ ok: boolean; reason?: string }>('neo.todo.wait', {
      todoId,
      reason: 'Wait for the queue to drain.',
      probe: { every, ask: prompt },
      reviewAt,
    });
  for (const unsupported of [
    { adapter: 'hyperneo', id: 'local' },
    { ...ref, daemon: 'remote' },
  ]) {
    sessions.recordRef(todoId, unsupported, 2);
    assert.deepEqual(await wait(now + 3_600_000), {
      ok: false,
      reason: 'probe_unsupported_worker',
    });
  }
  sessions.recordRef(todoId, ref, 2);

  const schedules = async () =>
    (await call<{ schedules: SessionSchedule[] }>('schedule.session.list', { target: ref }))
      .schedules;
  const active = async () => {
    const schedule = (await schedules()).find((row) => row.status === 'active');
    assert(schedule?.nextRunAt && schedule.pendingJobId);
    return schedule;
  };
  const fire = async (schedule: SessionSchedule, expected: string) => {
    now = Math.max(now, schedule.nextRunAt!);
    const job = daemon.jobQueue.getJob(schedule.pendingJobId!);
    assert(job);
    const result = await fireJob(job);
    assert.deepEqual(result, { outcome: expected });
    return result;
  };
  const queue = () =>
    daemon.jobQueue.listJobs({ queue: 'worker_input' }).filter((job) => job.status === 'pending');
  const deliver = async () => {
    const [job] = daemon.jobQueue.dequeue('worker_input', 1);
    assert(job);
    return deliverJob(job);
  };
  const reviewAt = now + 7_200_000;
  const manager = daemon.sessionManager;
  const registry = manager.getOperationRegistry.bind(manager);
  let unconfirmed = 0;
  let reports = 0;
  let simulateUnconfirmed = false;
  manager.getOperationRegistry = (): OperationRegistry => {
    const actual = registry();
    return {
      ...actual,
      get: (name) => {
        const operation = actual.get(name);
        if (!operation) return undefined;
        if (name === 'message.send')
          return {
            ...operation,
            execute: (input, caller) => {
              reports++;
              return operation.execute(input, caller);
            },
          };
        if (name === 'work.send' && simulateUnconfirmed)
          return {
            ...operation,
            execute: async () => {
              unconfirmed++;
              return { ok: true, value: { delivered: false, unconfirmed: true } };
            },
          };
        return operation;
      },
    };
  };
  status = 'running';
  assert((await wait(reviewAt)).ok);
  assert.equal(stops, 1);
  assert.equal(status, 'stopped');
  const visible = await call<{ entry: NeoAskEntry }>('neo.matter.read', { matterId: askId });
  const line = visible.entry.todos.find((entry) => entry.id === todoId)?.status;
  assert.match(line ?? '', /Checks every 10 min/);
  assert(line?.includes(new Date(reviewAt).toISOString()));
  steps.waitingStatus = line;
  assert.equal((await active()).nextRunAt, now + 600_000);
  await fire(await active(), 'fired');
  assert.equal(queue().length, 1);
  await deliver();
  assert.equal(submitted.length, 1);
  steps.deliveredAfterInterrupt = true;
  status = 'running';
  await fire(await active(), 'skipped_busy');
  status = 'queued';
  await fire(await active(), 'skipped_busy');
  status = 'needs_you';
  await fire(await active(), 'skipped_needs_you');
  status = 'done';
  await fire(await active(), 'fired');
  assert.equal(queue().length, 1);
  await deliver();
  assert.equal(submitted.length, 2);
  assert(submitted.every((text) => text.includes(ask)));
  await fire(await active(), 'fired');
  assert.equal(queue().length, 1);
  const prior = await active();
  await fire(prior, 'skipped_not_due');
  assert.equal(queue().length, 1);
  const old = await active();
  assert((await wait(now + 1_800_000, 'Check the replacement condition.')).ok);
  assert.deepEqual(await deliver(), { outcome: 'probe_expired' });
  status = 'running';
  await fire(old, 'source_gone');
  status = 'done';
  await fire(await active(), 'fired');
  const latest = await active();
  now = todos.getTodo(todoId)!.wait!.reviewAt!;
  assert.deepEqual(await deliver(), { outcome: 'probe_expired' });
  status = 'running';
  await fire(latest, 'source_gone');
  assert.equal(submitted.length, 2);
  assert.equal(queue().length, 0);
  const expired = db
    .prepare(
      "SELECT COUNT(*) AS count FROM work_delivery_inputs WHERE json_extract(outcome, '$.failure') = 'probe_expired'"
    )
    .get();
  assert.deepEqual(expired, { count: 2 });
  steps.probeOutcomes = {
    submissions: submitted.length,
    coalesced: 1,
    expired: 2,
    sourceGone: 2,
    busy: 2,
    needsYou: 1,
  };

  assert((await wait(now + 3_600_000)).ok);
  simulateUnconfirmed = true;
  status = 'done';
  const unanswered = await active();
  await fire(unanswered, 'skipped_delivery_unconfirmed');
  await fire(unanswered, 'superseded');
  assert.equal(unconfirmed, 1);
  const next = await active();
  await fire(next, 'skipped_delivery_unconfirmed');
  const runs = (
    await call<{ runs: { outcome: string; messageId: string | null }[] }>('schedule.session.runs', {
      scheduleId: unanswered.id,
    })
  ).runs;
  assert.equal(unconfirmed, 2);
  assert.deepEqual(
    runs.map((row) => row.outcome),
    ['skipped_delivery_unconfirmed', 'skipped_delivery_unconfirmed']
  );
  assert.equal(new Set(runs.map((row) => row.messageId)).size, 2);
  steps.unconfirmed = { attempts: unconfirmed, distinctOccurrences: 2 };
  assert((await call<{ ok: boolean }>('neo.todo.wait', { todoId, reason: null })).ok);
  status = 'running';
  await fire(await active(), 'source_gone');
  assert.equal(reports, 0);
  const neoMessages = db
    .prepare('SELECT COUNT(*) AS count FROM sdk_messages WHERE session_id = ?')
    .get(root);
  assert.deepEqual(neoMessages, { count: 0 });
  steps.cleared = true;
  status = 'done';
  assert((await wait(now + 3_600_000)).ok);
  archived = true;
  status = 'stopped';
  await fire(await active(), 'target_gone');
  assert.equal(unconfirmed, 2);
  assert.equal(queue().length, 0);
  steps.archivedTargetGone = true;
  steps.neoMessages = 0;
  archived = false;
  status = 'running';
  const reminder = await call<{ ok: boolean; schedule: SessionSchedule }>(
    'schedule.session.create',
    {
      target: ref,
      cadence: { kind: 'every', everyMs: 60_000 },
      note: 'Check the release checklist.',
    }
  );
  assert(reminder.ok);
  await fire(reminder.schedule, 'skipped_busy');
  assert.equal(reminderReads, 0, 'a busy reminder should skip source reads');
  status = 'done';
  await fire(await active(), 'skipped_delivery_unconfirmed');
  assert.equal(reminderReads, 1, 'an idle reminder should read its source');
  steps.reminderFactsReads = { busy: 0, idle: reminderReads };

  const runNeoJob = async (queue: string, result: Record<string, boolean>) => {
    const handler = jobs.get(queue);
    assert(handler);
    const job = daemon.jobQueue.enqueue({ queue, payload: { scope: 'neo' }, runAt: now });
    assert.deepEqual(await handler(job), result);
  };
  const refresh = () => runNeoJob('neo.work.driver.refresh', { refreshed: true });
  const sweep = () => runNeoJob('neo.pack.sweep', { swept: true });
  const readTodo = async (id: string) => {
    const { entry } = await call<{ entry: NeoAskEntry }>('neo.matter.read', { matterId: askId });
    const todo = entry.todos.find((item) => item.id === id);
    assert(todo);
    return todo;
  };
  const attention = () =>
    (
      db
        .prepare(`SELECT json_extract(payload, '$.message.message.content') AS text
       FROM job_queue WHERE queue = 'mailbox' AND json_extract(payload, '$.to.sessionId') = ?`)
        .all(root) as { text: string }[]
    )
      .map(({ text }) => text)
      .join('\n');
  const timedId = 'time-only';
  todos.addTodo(
    timedId,
    askId,
    {
      title: 'Time-only wait',
      doneWhen: 'Time passes',
      instruction: null,
      check: null,
      named: null,
      approvedAt: 1,
    },
    1
  );
  const early = now + 60_000;
  assert((await wait(early)).ok);
  assert(
    (
      await call<{ ok: boolean }>('neo.todo.wait', {
        todoId: timedId,
        reason: 'Wait for the timer.',
        reviewAt: early,
      })
    ).ok
  );
  now = early - 1;
  await refresh();
  await sweep();
  assert.equal((await readTodo(todoId)).blockedBy, 'waiting');
  assert.doesNotMatch(attention(), /\(probe-todo\): its wait is due for review/);
  now = early;
  await refresh();
  assert.equal(
    (await readTodo(todoId)).blockedBy,
    'waiting',
    'a probed wait stays waiting at review time'
  );
  assert.notEqual((await readTodo(timedId)).blockedBy, 'waiting', 'a time-only wait resumes');
  await sweep();
  assert.match(attention(), /\(probe-todo\): its wait is due for review/);
  steps.deadline = { waitReview: true, timedWaitResumed: true, explicitMinutes: 1 };

  const probeWait = (minutes: number, until?: Record<string, unknown>) =>
    call<{ ok: boolean }>('neo.todo.wait', {
      todoId,
      reason: 'Wait for the queue to drain.',
      probe: { every: minutes, ask },
      until,
    });
  const currentProbeSchedule = async () => {
    const sourceId = `${todoId}:${todos.getTodo(todoId)!.wait!.since}`;
    const schedule = (await schedules()).find((row) => row.sourceId === sourceId);
    assert(schedule?.nextRunAt && schedule.pendingJobId);
    return schedule;
  };
  for (const [minutes, hours] of [
    [10, 1],
    [240, 16],
  ]) {
    assert((await probeWait(minutes)).ok);
    const { since, reviewAt: deadline } = todos.getTodo(todoId)!.wait!;
    assert.equal(deadline, since + hours * 3_600_000);
    assert((await readTodo(todoId)).status.includes(new Date(deadline!).toISOString()));
    if (minutes === 10) {
      const priorReviews = [...attention().matchAll(/\(probe-todo\): its wait is due for review/g)]
        .length;
      status = 'running';
      await fire(await currentProbeSchedule(), 'skipped_busy');
      now = deadline!;
      await refresh();
      assert.equal((await readTodo(todoId)).blockedBy, 'waiting');
      await sweep();
      assert.equal(
        [...attention().matchAll(/\(probe-todo\): its wait is due for review/g)].length,
        priorReviews + 1
      );
      status = 'done';
    }
  }
  steps.defaultHours = { every10: 1, every240: 16 };
  assert(
    (await probeWait(10, { pack: 'core', kind: 'todo_done', params: { todoId: timedId } })).ok
  );
  const conditionSchedule = await currentProbeSchedule();
  await refresh();
  assert.equal((await readTodo(todoId)).blockedBy, 'waiting');
  const timer = todos.getTodo(timedId)!;
  todos.updateTodo(timer, { state: 'done', finishedAt: now }, now);
  await refresh();
  assert.notEqual((await readTodo(todoId)).blockedBy, 'waiting');
  await fire(conditionSchedule, 'source_gone');
  steps.conditionStillReleases = true;
  console.log(`wait-probe PASS ${JSON.stringify(steps)}`);
} finally {
  Date.now = clock;
  JobQueueProcessor.prototype.register = register;
  SessionScheduler.prototype.facts = readFacts;
  DaemonExtensions.prototype.adapters = extensions;
  await transport?.close();
  await app?.cleanup();
  globalThis.fetch = fetch;
  writeFileSync(join(run, 'evidence/neo-wait-probe.json'), JSON.stringify(steps, null, 2));
}
