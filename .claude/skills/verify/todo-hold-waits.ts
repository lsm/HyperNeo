import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { WorkTurnRepository } from '../../../packages/daemon/src/storage/repositories/work-turn-repository.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import {
  createNeoOperations,
  createNeoService,
} from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import type { NeoTodo } from '../../../packages/shared/src/types/neo-ask.ts';
import type { NeoWorkPr } from '../../../packages/shared/src/types/neo-snapshot.ts';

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
  const root = 'neo:00000000-0000-4000-8000-000000001179';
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
  const url = (n: number) => `https://github.com/example/work/pull/${n}`;
  const until = (...urls: string[]) => ({ pack: 'coding', kind: 'pr_merged', params: { urls } });
  const rows = new Map<string, NeoWorkPr>();
  const pr = (n: number, state: NeoWorkPr['state']) =>
    rows.set(url(n), { url: url(n), state, checks: 'none', review: 'none' });
  const calls: string[][] = [];
  let pending: ((urls: readonly string[]) => Promise<NeoWorkPr[] | null>) | undefined;
  Object.assign(service, {
    readPrs: async (urls: readonly string[]) => {
      calls.push([...urls]);
      return pending ? pending(urls) : urls.flatMap((key) => rows.get(key) ?? []);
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
        ['work.stop', 'work.status'].includes(entry.name)
          ? {
              ...entry,
              execute: async () => ({
                ok: true,
                value: { status: 'stopped', lastActivityAt: at, stopped: true },
              }),
            }
          : entry
      ),
  ]);
  app.sessionManager.setOperationRegistryProvider(() => registry);
  await transport.connect();

  const rpc = <T>(name: string, input: object) =>
    hub.request<T>('operation.invoke', { name, input });
  const askId = (id: string) => `ask-${id}`;
  const add = (id: string, check: NeoTodo['check'] = null, approvedAt: number | null = at) => {
    todos.openMatter({
      id: askId(id),
      sessionId: root,
      projectId: null,
      originMessageId: null,
      title: id,
      request: 'Synthetic work',
      createdAt: at,
    });
    return todos.addTodo(
      id,
      askId(id),
      {
        title: id,
        doneWhen: 'Observed',
        check,
        named: null,
        instruction: null,
        approvedAt,
      },
      at
    );
  };
  const read = async (id: string) => {
    const result = await rpc<{ entry: { todos: NeoTodo[] } }>('neo.matter.read', { matterId: askId(id) });
    const todo = result.entry.todos.find((item) => item.id === id);
    assert(todo, id);
    return todo;
  };
  const wait = (id: string, fields: object = {}) =>
    rpc<{ ok: boolean; reason?: string }>('neo.todo.wait', {
      todoId: id,
      reason: `Wait ${id}`,
      ...fields,
    });
  const waiting = async (id: string, ...urls: string[]) => {
    add(id);
    assert.equal((await wait(id, { until: until(...urls) })).ok, true);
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
  const edit = async (id: string) =>
    assert.equal(
      (await rpc<{ ok: boolean }>('neo.todo.edit', { todoId: id, title: `Edited ${id}` })).ok,
      true
    );

  pr(1, 'OPEN');
  pr(2, 'OPEN');
  await waiting('unstarted', url(1));
  const currentWait = await read('unstarted');
  const repeated = await wait('unstarted', { reason: 'Still waiting', until: until(url(1)) });
  assert.match(repeated.reason ?? '', /^wait_repeated:/);
  assert.deepEqual(await read('unstarted'), currentWait);
  evidence.repeated = repeated;
  pr(9, 'OPEN');
  const started = add('started', until(url(9)));
  const ref = { adapter: 'hyperneo', id: 'synthetic-worker' };
  todoSessions.create(started.id, { verb: 'send', ref });
  todoSessions.recordRef(started.id, ref, at);
  todos.updateTodo(started, { state: 'doing', startedAt: at }, at);
  const waitStarted = await wait(started.id, { until: until(url(2)) });
  assert.equal(waitStarted.ok, true, waitStarted.reason);
  for (const todoId of ['unstarted', started.id]) {
    const decisionCard = await rpc<{ ok: boolean; reason?: string }>('neo.todo.hold', {
      todoId,
      decision: true,
      reason: 'Start or remove this step?',
    });
    assert.equal(decisionCard.ok, false, 'a condition wait does not offer a hold or pause card');
    assert.match(decisionCard.reason ?? '', /^not_holdable:/);
  }
  pr(1, 'MERGED');
  pr(2, 'MERGED');
  clock++;
  await refresh();
  assert.equal(
    (await read('unstarted')).state,
    'todo',
    'a named merged PR releases an unstarted todo'
  );
  const released = await read('started');
  assert.equal(released.blockedBy, 'worker');
  assert.deepEqual(todoSessions.readRef('started'), ref);
  await refresh();
  assert.equal(
    (await read('started')).blockedBy,
    'worker',
    'the released worker still needs continuing'
  );
  const digests = notices('neo_notes').filter((text) => text.includes('stopped waiting'));
  assert.equal(digests.length, 2, 'one digest per wait end after two refreshes');
  assert(digests.some((text) => text.includes(url(1))));
  assert(digests.some((text) => text.includes(url(2)) && text.includes('continue')));
  evidence.release = { calls: [...calls], digests };

  add('missing');
  add('already-merged');
  add('already-closed');
  pr(4, 'CLOSED');
  await assert.rejects(
    wait('missing', { until: until(url(1), url(3)) }),
    /Could not verify the wait condition/
  );
  const alreadyMerged = await wait('already-merged', { until: until(url(1)) });
  const alreadyClosed = await wait('already-closed', { until: until(url(4)) });
  assert.match(alreadyMerged.reason ?? '', /^wait_already_met:/);
  assert.match(alreadyClosed.reason ?? '', /^wait_unavailable:/);
  for (const id of ['missing', 'already-merged', 'already-closed'])
    assert.equal((await read(id)).state, 'todo', id);
  evidence.refused = { alreadyMerged, alreadyClosed };

  add('temporarily-unavailable');
  pending = async () => null;
  await assert.rejects(
    wait('temporarily-unavailable', { until: until(url(11)) }),
    /Could not verify the wait condition/
  );
  assert.equal((await read('temporarily-unavailable')).state, 'todo');
  pending = undefined;
  pr(11, 'OPEN');
  assert.equal((await wait('temporarily-unavailable', { until: until(url(11)) })).ok, true);
  assert.equal((await read('temporarily-unavailable')).blockedBy, 'waiting');
  evidence.retriedAfterReadFailure = true;

  pr(3, 'OPEN');
  pr(4, 'OPEN');
  pr(5, 'OPEN');
  await waiting('merge-missing', url(1), url(3));
  await waiting('closed-missing', url(4), url(3));
  add('closed', null, null);
  assert.equal((await wait('closed', { until: until(url(4)) })).ok, true);
  await waiting('unrelated', url(5));
  rows.delete(url(3));
  pr(4, 'CLOSED');
  const reporter = { adapter: 'hyperneo', id: 'synthetic-reporter' };
  todoSessions.create('unrelated', { verb: 'adopt', ref: reporter, boundAt: at - 1 });
  todoSessions.recordRef('unrelated', reporter, at - 1);
  const foreign = url(10);
  pr(10, 'MERGED');
  rows.get(foreign)!.createdAt = at;
  await new WorkTurnRepository(db).record(reporter, [
    {
      id: 'reported',
      startedAt: at,
      endedAt: at + 1,
      ended: 'done',
      inputs: [],
      urls: [foreign],
      finalUrls: [foreign],
      complete: true,
      cursor: JSON.stringify({ seq: 1, consumed: 1 }),
    },
  ]);
  pr(5, 'OPEN');
  add('completion', until(url(1)));
  assert.equal((await wait('completion', { until: until(url(5)) })).ok, true);
  calls.length = 0;
  await refresh();
  for (const id of ['merge-missing', 'closed-missing', 'closed', 'unrelated'])
    assert.equal((await read(id)).blockedBy, 'waiting', id);
  assert.equal((await read('completion')).state, 'done');
  assert(
    calls.some((urls) => urls.length === 1 && urls[0] === foreign),
    'the todo reports another merged PR'
  );
  assert(
    calls.some((urls) => urls.length === 1 && urls[0] === url(5)),
    'only the named PR is read for the wait'
  );
  assert(!calls.some((urls) => urls.includes(url(5)) && urls.includes(foreign)));
  await wake();
  const closed = () => notices('mailbox').filter((text) => text.includes('(closed)'));
  assert.equal((await read('closed')).approvedAt, null);
  assert.equal(todos.getTodo('closed')?.wait?.failed?.url, url(4));
  assert.equal(closed().length, 1, 'the unapproved failed wait reaches Neo on the list');
  assert.match(closed()[0], /# Neo attention round/);
  assert.match(closed()[0], /\(closed\): its wait condition failed/);
  assert(!notices('mailbox').some((text) => text.includes('-missing)')));
  await edit('closed');
  await wake();
  assert.equal(closed().length, 1, 'a title edit does not send an extra list');
  clock += HOUR / 2;
  await wake();
  assert.equal(closed().length, 2, 'one more list after 30 minutes');
  assert.match(closed()[1], /Todo "Edited closed" \(closed\): its wait condition failed/);
  evidence.failed = closed();

  pr(6, 'OPEN');
  await waiting('read-failed', url(6));
  const beforeFailure = await read('read-failed');
  pending = async () => null;
  await refresh();
  assert.deepEqual(await read('read-failed'), beforeFailure);
  pending = undefined;

  pr(7, 'OPEN');
  pr(8, 'OPEN');
  await waiting('race', url(7));
  pr(7, 'MERGED');
  const began = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<NeoWorkPr[]>();
  pending = async (urls) => {
    if (!urls.includes(url(7))) return urls.flatMap((key) => rows.get(key) ?? []);
    began.resolve();
    return finish.promise;
  };
  const racing = refresh();
  await Promise.race([
    began.promise,
    racing.then(() => {
      throw new Error('Expected a pending PR read');
    }),
  ]);
  const rewait = await wait('race', { reason: 'Replacement wait', until: until(url(8)) });
  finish.resolve([rows.get(url(7))!]);
  await racing;
  pending = undefined;
  assert.equal(rewait.ok, true);
  assert.equal((await read('race')).blockedReason, 'Replacement wait');
  evidence.pendingReadFenced = true;

  add('invalid', null, null);
  for (const input of [
    { until: until() },
    { until: { ...until(url(1)), kind: 'unknown' } },
    { until: until('not a pull request') },
  ])
    assert.match((await wait('invalid', input)).reason ?? '', /^unsupported_until:/);
  for (const input of [{}, { reviewAt: clock - 1 }, { reviewAt: clock + 31 * 24 * HOUR }])
    assert.equal((await wait('invalid', input)).ok, false);
  assert.equal((await read('invalid')).state, 'todo');
  assert.equal(todos.listQuestions(askId('invalid')).length, 0);
  const reviewAt = clock + HOUR;
  assert.equal((await wait('invalid', { until: until(url(5)), reviewAt })).ok, true);
  add('timed');
  assert.equal((await wait('timed', { reviewAt })).ok, true);
  const review = () => notices('mailbox').filter((text) => text.includes('(invalid)'));
  clock = reviewAt - HOUR / 2;
  await wake();
  assert.equal(review().length, 0);
  clock = reviewAt;
  await wake();
  assert.equal(review().length, 1, 'the unapproved wait reaches Neo at its explicit review time');
  assert.match(review()[0], /\(invalid\): its wait is due for review/);
  await refresh();
  assert.equal((await read('timed')).state, 'todo', 'a time-only wait ends at its review time');
  assert(notices('neo_notes').some((text) => text.includes('(timed) stopped waiting at its review time')));
  evidence.validation = true;

  add('human');
  const humanHold = await rpc<{ ok: boolean; reason?: string }>('neo.todo.hold', {
    todoId: 'human',
    reason: 'Human hold',
  });
  assert.equal(humanHold.ok, true, humanHold.reason);
  assert.match((await wait('human', { reviewAt: clock + HOUR })).reason ?? '', /^todo_held:/);
  const human = () => notices('mailbox').filter((text) => text.includes('(human)'));
  clock += 31 * 24 * HOUR;
  await wake();
  assert.equal(human().length, 0, 'a human hold never wakes Neo');
  assert.equal((await read('human')).blockedBy, 'held');
  evidence.humanHold = true;
  console.log(`PASS: ${Object.keys(evidence).length} scenarios, ${digests.length} release digests`);
} catch (error) {
  evidence.error = String(error);
  throw error;
} finally {
  await transport.close();
  await service.dispose();
  await app.cleanup();
  Date.now = realNow;
  writeFileSync(join(run, 'evidence/todo-hold-waits.json'), JSON.stringify(evidence, null, 2));
}
