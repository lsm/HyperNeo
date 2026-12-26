import { approveStandaloneProposal } from './accepted-ask-fixtures.ts';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createWorkVerbOperations } from '../../../packages/daemon/src/lib/drivers/work-operations.ts';
import { planSessionReuse } from '../../../packages/daemon/src/lib/neo/session-reuse.ts';
import type { WorkAdapter, WorkSummary } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { gatewayFor } from '../../../packages/daemon/src/storage/db-gateway/db-gateway.ts';
import { neoMatterInputReads } from '../../../packages/daemon/src/storage/repositories/neo-matter-input-worker.ts';
import { readReusableWorkers, recordWorkerStarted } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';
import { packWorkerStartFixture } from '../../../packages/daemon/tests/unit/helpers/pack-worker-start.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
mkdirSync(join(run, 'evidence'), { recursive: true });
mkdirSync(join(run, 'bin'), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });
const app = await createDaemonApp({ config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false });
const cases: unknown[] = [];
try {
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  process.stdout.write(`Affinity proof daemon port: ${app.server.port}\n`);
  const db = app.db.getDatabase();
  const place = { machine: 'fixture', name: 'Fixture', folder: join(run, 'workspace') };
  let candidates: WorkSummary[] = [];
  const busy = new Set<string>();
  const sent: string[] = [];
  const compacted: string[] = [];
  const fresh: string[] = [];
  const worker = (id: string): WorkSummary => ({ ref: { adapter: 'fixture', id }, title: id, place, status: 'done', lastActivityAt: 1 });
  const adapter: WorkAdapter = {
    id: 'fixture', capabilities: ['find', 'send', 'start'],
    find: () => [{ place, work: candidates, lastActivityAt: 1, openCount: candidates.length, archivedCount: 0, adapters: ['fixture'] }],
    status: async ref => ({ ok: true, value: { ...worker(ref.id), status: busy.has(ref.id) ? 'running' : 'done' } }),
    compact: async ref => { compacted.push(ref.id); return { ok: true, value: { compacted: true } }; },
    send: async ref => { assert.equal(compacted.at(-1), ref.id); sent.push(ref.id); return { ok: true, value: { delivered: true } }; },
    start: async () => { const id = `fresh-${fresh.length}`; fresh.push(id); return { ok: true, value: worker(id) }; },
  };
  const registry = createOperationRegistry(createWorkVerbOperations({
    adapters: () => [adapter], remote: { list: () => [], invoke: async () => ({}) }, daemonName: 'fixture',
    freeWorkers: (id, todoId, sessionId) => readReusableWorkers(db, id, todoId, sessionId),
    reusePolicy: async (id, todoId, caller) => {
      const facts = await gatewayFor(db).call(neoMatterInputReads, 'sessionReuseFacts', id, todoId!, caller.sessionId!);
      assert(facts);
      return planSessionReuse(facts).policy;
    },
    recordStarted: ref => recordWorkerStarted(db, ref),
    startPlace: input => ({ value: { ...input, place } }),
  }));
  const world = packWorkerStartFixture(db, {
    invoke: (name, input) => invokeOperation(registry, name, input, { source: 'internal', role: 'neo', sessionId: 'fixture-neo' }),
  });
  let askNumber = 0;
  const open = async () => { const result = await world.invoke('neo.matter.propose', { title: `Synthetic matter ${askNumber++}`, sourcePlan: null, goal: false, request: 'Track tasks', todos: [] }); return (await approveStandaloneProposal(world.store, result)).id; };
  const finished = (askId: string) => world.store.listTodos(askId).filter(({ state }) => state === 'done').map(({ id }) => id);
  const bind = async (askId: string, id: string, at: number) => {
    const result = await world.invoke('neo.todo.add', { ...world.draft(id), after: finished(askId), askId, target: undefined });
    world.bind(result.todo.id, id);
    recordWorkerStarted(db, { adapter: 'fixture', id });
    world.store.updateTodo(world.store.getTodo(result.todo.id)!, { state: 'done', startedAt: at, finishedAt: Date.now() }, at);
    assert.equal(world.store.getTodo(result.todo.id)?.state, 'done');
    return result.todo.id;
  };
  const start = async (askId: string, title: string, expected: string, excluded: string[] = []) => {
    const before = sent.length;
    const compactedBefore = compacted.length;
    const result = await world.invoke('neo.todo.add', { ...world.draft(title, excluded), plan: false, after: finished(askId), askId });
    const ref = world.sessions.readRef(result.todo.id);
    const inputs = world.sessions.inputs.list(result.todo.id);
    assert.equal(ref?.id, expected, JSON.stringify(result));
    assert.equal(result.todo.state, 'doing');
    assert.equal(result.todo.askId, askId);
    assert.equal(inputs.length, 1);
    cases.push({ title, expected, actual: ref, sent: sent.slice(before), compacted: compacted.slice(compactedBefore), attached: result.todo.askId === askId, inputs: inputs.length, exclusions: world.calls.at(-1)?.input.excludeRefs });
  };

  const ask = await open();
  await bind(ask, 'follow-older', 10);
  await bind(ask, 'follow-latest', 20);
  recordWorkerStarted(db, { adapter: 'fixture', id: 'follow-other' });
  candidates = ['follow-other', 'follow-older', 'follow-latest'].map(worker);
  await start(ask, 'Follow-up', 'follow-latest');

  const busyAsk = await open();
  await bind(busyAsk, 'busy-older', 30);
  await bind(busyAsk, 'busy-latest', 40);
  recordWorkerStarted(db, { adapter: 'fixture', id: 'busy-other' });
  busy.add('busy-latest');
  candidates = ['busy-other', 'busy-latest', 'busy-older'].map(worker);
  await start(busyAsk, 'Busy follow-up', 'busy-older');

  const reviewAsk = await open();
  const author = await bind(reviewAsk, 'review-author', 60);
  await bind(reviewAsk, 'review-independent', 50);
  candidates = ['review-author', 'review-independent'].map(worker);
  await start(reviewAsk, 'Independent review', 'review-independent', [author]);

  const oldAsk = await open();
  await bind(oldAsk, 'borrow-oldest', 70);
  world.store.settleMatter(world.store.getMatter(oldAsk)!, 'done', 'Observed', 100);
  const recentAsk = await open();
  await bind(recentAsk, 'borrow-recent', 80);
  world.store.settleMatter(world.store.getMatter(recentAsk)!, 'done', 'Observed', 200);
  const newAsk = await open();
  candidates = ['borrow-recent', 'borrow-oldest'].map(worker);
  await start(newAsk, 'New matter', 'fresh-0');

  const unavailableAsk = await open();
  await bind(unavailableAsk, 'no-free-worker', 90);
  busy.add('no-free-worker');
  candidates = [worker('no-free-worker')];
  await start(unavailableAsk, 'No idle worker', 'fresh-1');
  assert.deepEqual(fresh, ['fresh-0', 'fresh-1']);
  assert.deepEqual(sent, ['follow-latest', 'busy-older', 'review-independent']);
  assert.deepEqual(compacted, sent);
  process.stdout.write('PASS: core todo starts prefer ask affinity, refresh busy workers, respect pack exclusions, and start fresh for a new ask or when no worker is idle\n');
} finally {
  writeFileSync(join(run, 'evidence/ask-worker-affinity.json'), JSON.stringify(cases, null, 2));
  await app.cleanup();
}
