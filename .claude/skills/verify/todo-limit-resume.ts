import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { admitDriverLimit } from '../../../packages/daemon/src/lib/drivers/driver-limit-gate.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { globalSettingsWrites } from '../../../packages/daemon/src/storage/repositories/global-settings-writes.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import {
  createNeoOperations,
  createNeoService,
} from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import type { NeoTodo } from '../../../packages/shared/src/types/neo-ask.ts';
import type { DriverHealth } from '../../../packages/shared/src/types/settings.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'));
mkdirSync(join(run, 'workspace'));
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
globalThis.fetch = (() => {
  throw new Error('External HTTP disabled');
}) as typeof fetch;

const realNow = Date.now;
const at = Date.now();
const HOUR = 3_600_000;
let clock = at;
Date.now = () => clock;
const LIMIT = "You've hit your weekly limit · resets 8am (America/New_York)";
const evidence: Record<string, unknown> = {};
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
  },
  verbose: false,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  createSocket: createLocalSocket,
  url: `ws://127.0.0.1:${app.server.port}/ws`,
});
hub.registerTransport(transport);
const service = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
try {
  assert.notEqual(app.server.port, 8399);
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const root = 'neo:00000000-0000-4000-8000-000000012186';
  const db = app.db.getDatabase();
  await app.db.createSession({
    id: root,
    title: 'Synthetic Neo',
    workspacePath: join(run, 'workspace'),
    createdAt: new Date(at).toISOString(),
    lastActiveAt: new Date(at).toISOString(),
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: {
      messageCount: 0,
      totalTokens: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCost: 0,
      toolCallCount: 0,
    },
  });
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const { todos, todoSessions } = service;
  const saveHealth = (limitedUntil?: number) =>
    app.db.gateway.call(globalSettingsWrites, 'driverHealth', 'hyperneo', {
      status: limitedUntil ? 'unavailable' : 'ok',
      reason: limitedUntil ? LIMIT : 'ready',
      clientVersions: {},
      checkedAt: clock,
      unverifiedVersion: false,
      ...(limitedUntil ? { limitedUntil } : {}),
    } satisfies DriverHealth);
  const readHealth = async () =>
    ((await app.db.gateway.call(globalSettingsWrites, 'readDriverHealth')) as Record<
      string,
      DriverHealth
    >)['hyperneo'];

  const calls: { name: string; message?: string; refused?: string }[] = [];
  const gated = (name: string) => async (input: Record<string, unknown>) => {
    const refused = admitDriverLimit(await readHealth(), Date.now());
    calls.push({
      name,
      ...(typeof input.message === 'string' ? { message: input.message } : {}),
      ...(refused ? { refused: refused.reason } : {}),
    });
    if (refused) return refused;
    if (name === 'work.send') return { ok: true, value: { delivered: true } };
    const place = { machine: 'laptop', name: 'workspace', folder: join(run, 'workspace') };
    const ref = { adapter: 'hyperneo', id: `worker-${calls.length}` };
    const started = { ref, title: 'Synthetic worker', place, status: 'running' };
    return { ok: true, value: { ...started, lastActivityAt: Date.now() } };
  };
  let delivered = false;
  const idle = async (input: Record<string, unknown>) => ({
    ok: true,
    value: {
      ref: input.ref,
      title: 'Synthetic worker',
      place: { machine: 'laptop', name: 'workspace', folder: join(run, 'workspace') },
      status: !delivered && (input.ref as { id?: string }).id === todoSessions.readRef('running')?.id
          ? 'done'
          : 'running',
      lastActivityAt: at,
    },
  });
  const original = app.sessionManager.getOperationRegistry();
  const neoOperations = createNeoOperations(service);
  const neoNames = new Set(neoOperations.map(({ name }) => name));
  const registry = createOperationRegistry([
    ...neoOperations,
    ...original.entries
      .filter(({ name }) => !neoNames.has(name))
      .map((entry) =>
        entry.name === 'work.start' || entry.name === 'work.send'
          ? { ...entry, execute: gated(entry.name) }
          : entry.name === 'work.status'
            ? { ...entry, execute: idle }
            : entry.name === 'work.stop'
              ? { ...entry, execute: async () => ({ ok: true, value: { stopped: true } }) }
              : entry
      ),
  ]);
  app.sessionManager.setOperationRegistryProvider(() => registry);
  await transport.connect();

  const rpc = <T>(name: string, input: object) =>
    hub.request<T>('operation.invoke', { name, input });
  const add = (id: string) => {
    todos.openMatter({
      id: `ask-${id}`,
      sessionId: root,
      projectId: null,
      originMessageId: null,
      title: id,
      request: 'Synthetic work',
      createdAt: at,
    });
    const todo = todos.addTodo(
      id,
      `ask-${id}`,
      {
        title: id,
        doneWhen: 'Observed',
        check: null,
        named: null,
        instruction: 'Do it.',
        approvedAt: at,
      },
      at
    );
    todoSessions.create(id, {
      verb: 'start',
      adapter: 'hyperneo',
      place: { machine: 'laptop', name: 'workspace', folder: join(run, 'workspace') },
    });
    return todo;
  };
  const read = async (id: string) => {
    const result = await rpc<{ entry: { todos: NeoTodo[] } }>('neo.matter.read', { matterId: `ask-${id}` });
    const todo = result.entry.todos.find((item) => item.id === id);
    assert(todo, id);
    return todo;
  };
  const refresh = () =>
    service.todoRunner.refresh((message, error) => {
      throw new Error(message, { cause: error });
    });
  const notices = (queue: string) =>
    (
      db
        .prepare(
          `SELECT json_extract(payload, '$.message.message.content') AS text
       FROM job_queue WHERE queue = ? AND json_extract(payload, '$.to.sessionId') = ?
       ORDER BY rowid`
        )
        .all(queue, root) as { text: string }[]
    ).map(({ text }) => text);
  const wake = async () => {
    await service.sweepPacks();
    await service.sweepPacks();
  };

  await saveHealth();
  add('running');
  assert.equal((await service.todoRunner.start('running')).ok, true);
  assert.equal((await read('running')).state, 'doing', JSON.stringify(await read('running')));
  const reset = clock + 2 * HOUR;
  await saveHealth(reset);
  add('queued');
  await service.todoRunner.start('queued');
  clock++;
  await refresh();
  await refresh();
  for (const id of ['running', 'queued']) {
    const todo = await read(id);
    assert.equal(todo.blockedBy, 'waiting', `${id} waits for the reset: ${JSON.stringify(todo)}`);
    assert.equal(todos.getTodo(id)?.wait?.reviewAt, reset, `${id} waits until the reset`);
  }
  const wakesBefore = notices('mailbox').length;
  clock += HOUR;
  await wake();
  assert.equal(notices('mailbox').length, wakesBefore, 'Neo is not woken while the worker waits');
  evidence.waiting = { running: await read('running'), queued: await read('queued') };

  clock = reset + 1;
  await refresh();
  const continued = db
    .prepare(
      "SELECT todo_id AS todoId, target, message FROM work_delivery_inputs WHERE message LIKE '%usage limit has reset%'"
    )
    .all() as { todoId: string; target: string; message: string }[];
  assert.equal(continued.length, 1, `the daemon continues the worker: ${JSON.stringify(calls)}`);
  assert.equal(continued[0].todoId, 'running');
  assert(continued[0].target.includes(`"${todoSessions.readRef('running')?.id}"`), continued[0].target);
  const restarted = calls.filter((call) => call.name === 'work.start' && !call.refused);
  assert.equal(restarted.length, 2, `the refused start runs again after the reset`);
  assert.equal((await read('queued')).state, 'doing');
  assert.notEqual((await read('running')).blockedBy, 'failure');
  await wake();
  assert.equal(
    notices('mailbox').length,
    wakesBefore,
    `the next sweep wakes no Neo turn while the continue is queued: ${JSON.stringify(notices('mailbox').slice(wakesBefore))}`
  );
  delivered = true;
  clock += HOUR;
  await refresh();
  await wake();
  assert.equal(notices('mailbox').length, wakesBefore, 'a delivered continue wakes no Neo turn');
  const digests = notices('neo_notes').filter((text) => text.includes('usage limit reset'));
  assert.equal(digests.length, 2, `one digest per resumed todo: ${JSON.stringify(digests)}`);
  evidence.resumed = { calls, continued, digests, running: await read('running') };
  const cardedReset = clock + HOUR;
  await saveHealth(cardedReset);
  const waiting = todos.getTodo('running')!;
  todos.updateTodo(waiting, {
    state: 'blocked', blockedBy: 'waiting', blockedReason: 'Fixture usage limit',
    wait: { since: clock, reviewAt: cardedReset, driverLimit: 'continue' },
  }, clock);
  assert.equal(todos.getTodo('running')?.wait?.reviewAt, cardedReset);
  const card = todos.askQuestion('limit-card', 'ask-running', {
    kind: 'reply', text: 'Which route should the worker take?', todoId: 'running',
    options: null, multiple: false, noLabel: null, yesLabel: null,
  }, clock);
  clock = cardedReset + 1;
  await refresh();
  const carded = await read('running');
  assert.equal(carded.blockedBy, 'waiting');
  const cardWait = todos.getTodo('running')?.wait;
  assert.deepEqual(cardWait, { since: clock });
  const question = await rpc<{ question: { state: string } }>('neo.question.get', { questionId: card.id });
  assert.equal(question.question.state, 'open');
  const autoContinues = db.prepare("SELECT todo_id FROM work_delivery_inputs WHERE todo_id = 'running' AND message LIKE '%usage limit has reset%'").all();
  assert.deepEqual(autoContinues, [{ todo_id: 'running' }]);
  evidence.cardWait = { carded, cardWait, question, autoContinues };
  console.log(`PASS: ${calls.length} model calls, ${digests.length} digests, no Neo wake`);
} catch (error) {
  evidence.error = String(error);
  throw error;
} finally {
  await transport.close();
  await service.dispose();
  await app.cleanup();
  Date.now = realNow;
  writeFileSync(join(run, 'evidence/todo-limit-resume.json'), JSON.stringify(evidence, null, 2));
}
