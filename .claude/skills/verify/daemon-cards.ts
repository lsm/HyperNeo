import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
import { seedHistoricalAsk } from './accepted-ask-fixtures.ts';
process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { waitForSdkBodyCopy } from './wait-for-sdk-body-copy.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
for (const dir of ['workspace', 'bin', 'evidence']) mkdirSync(join(run, dir), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const hour = 3_600_000, start = Date.now(), realNow = Date.now;
let clock = start;
Date.now = () => clock;
const root = 'neo:00000000-0000-4000-8000-000000009504';
const evidence: Record<string, unknown> = { steps: [] };
const step = (name: string, data: unknown) => { (evidence.steps as unknown[]).push({ name, clock: clock - start, data }); console.log(name); };
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let service: ReturnType<typeof createNeoService> | undefined;
const open = async () => {
  app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'workspace') }), disableGoalProcessing: true }, verbose: false });
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  await waitForSdkBodyCopy(app.db.getDatabase());
  service = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
};
const close = async () => { await service?.dispose(); service = undefined; await app?.cleanup(); app = undefined; };
const registry = () => app!.sessionManager.getOperationRegistry();
const neo = async (name: string, input: unknown) => {
  const reply = await createOperationMcpHandler(registry, () => ({ sessionId: root, role: 'neo' }))({ name, input: withTodoOperationWork(name, input) });
  return JSON.parse(reply.content[0].text);
};
const refresh = () => service!.refreshDriverWork();
try {
  await open();
  await app!.db.createSession({ id: root, title: 'Synthetic daemon card owner', workspacePath: join(run, 'workspace'), createdAt: new Date(start).toISOString(), lastActiveAt: new Date(start).toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  new NeoRepository(app!.db.getDatabase()).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });

  const allCards = () => app!.db.getDatabase().prepare("SELECT cause, state FROM neo_questions WHERE state = 'open'").all() as { cause: string; state: string }[];
  const wakes = (id: string) => (app!.db.getDatabase().prepare("SELECT json_extract(payload, '$.message.message.content') AS text FROM job_queue WHERE queue = 'mailbox' ORDER BY created_at, rowid").all() as { text: string }[]).map((row) => String(row.text)).filter((text) => text.startsWith('# Neo attention round') && text.includes(`(${id}): `));
  const sweep = async () => { await service!.sweepPacks(); await service!.sweepPacks(); };

  service!.todos.openMatter({ id: 'checks', sessionId: root, projectId: null, originMessageId: null, title: 'Synthetic check-only work', sourcePlan: null, request: 'Wait for evidence', createdAt: start });
  const evidenceCheck = { pack: 'core', kind: 'evidence', params: { path: join(run, 'never-written') } };
  service!.todos.addTodo('first-todo', 'checks', { title: 'Form signed', doneWhen: 'Form signed', check: evidenceCheck, instruction: null, named: null, dependsOn: [], approvedAt: start }, start);
  clock += 1;
  await Promise.all([refresh(), refresh()]);
  await sweep();
  assert.deepEqual(allCards(), []);
  assert.equal(wakes('first-todo').length, 1);
  assert(wakes('first-todo')[0]!.includes('(first-todo): it has no instruction ('));
  step('check-only step: no card; it is on Neo’s list once as having no instruction', { cards: allCards(), lists: wakes('first-todo') });

  seedHistoricalAsk(service!.todos, root, { title: 'Synthetic failing start', sourcePlan: null, request: 'Start on a missing daemon' });
  const ask = await neo('neo.matter.propose', { title: 'Synthetic failing start', sourcePlan: null, goal: false, request: 'Start on a missing daemon' });
  assert.equal(ask.ok, true, JSON.stringify(ask));
  const added = await neo('neo.todo.add', { askId: ask.matter.id, title: 'Remote step', plan: false, after: [], instruction: 'Synthetic instruction', check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'never-written') } }, target: { verb: 'start', adapter: 'hyperneo', place: { daemon: 'synthetic-missing-daemon', machine: 'synthetic-machine', name: 'synthetic', folder: join(run, 'workspace') } } });
  step('failed start: add', added);
  assert.equal(added.ok, true, JSON.stringify(added));
  const failing = added.todo.id as string;
  await refresh();
  const retries = (app!.db.getDatabase().prepare('SELECT retries FROM neo_todo_sessions WHERE todo_id = ?').get(failing) as { retries: number }).retries;
  assert.equal(retries, 2);
  assert.deepEqual(allCards(), []);
  assert.equal(service!.todos.getTodo(failing)?.blockedBy, 'failure');
  clock += 30 * 60_000;
  await sweep();
  const failed = wakes(failing);
  step('failed start: two automatic retries, no card, then one wake to Neo', { retries, todo: service!.todos.getTodo(failing), wakes: failed });
  assert.equal(failed.length, 1);
  assert(failed[0]!.includes(`(${failing}): it failed (`));
  const removed = await neo('neo.todo.remove', { todoId: failing, reason: 'Synthetic: the daemon is gone.' });
  assert.equal(removed.ok, true, JSON.stringify(removed));
  step('failed start: Neo removes it', service!.todos.getTodo(failing));

  const sessions = new NeoTodoSessionRepository(app!.db.getDatabase());
  const ref = { adapter: 'hyperneo', id: 'synthetic-worker' };
  await app!.db.createSession({
    id: ref.id,
    title: 'Synthetic stopped worker',
    workspacePath: join(run, 'workspace'),
    createdAt: new Date(clock).toISOString(),
    lastActiveAt: new Date(clock).toISOString(),
    status: 'ended',
    config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  service!.todos.openMatter({ id: 'blocked', sessionId: root, projectId: null, originMessageId: null, title: 'Synthetic blocker', sourcePlan: null, request: 'Ask the human', createdAt: clock });
  service!.todos.addTodo('blocker-todo', 'blocked', { title: 'Deploy', doneWhen: 'Deployed', check: null, instruction: 'Deploy it', named: null, approvedAt: clock }, clock);
  sessions.create('blocker-todo', { verb: 'send', ref });
  sessions.recordRef('blocker-todo', ref, clock);
  sessions.recordLive('blocker-todo', 'stopped', undefined);
  await sessions.inputs.accept('blocker-todo', 'neo', { verb: 'send', ref }, 'Deploy it', clock);
  const dispatch = sessions.inputs.list('blocker-todo').at(-1)!.id;
  await sessions.inputs.recordOutcome(dispatch, { ref }, clock);
  const blocked = service!.todos.updateTodo(service!.todos.getTodo('blocker-todo')!, { state: 'blocked', blockedBy: 'worker', blockedReason: 'Needs the staging password', nextAction: 'Neo must answer the worker or ask the human with options.', report: 'Blocked (needs_human): Needs the staging password', startedAt: clock }, clock);
  sessions.recordNudge('blocker-todo', { since: clock, nudges: 0, blockerReport: { id: 'synthetic', dispatchId: dispatch, at: clock, triagedAt: blocked.updatedAt } });
  clock += 2 * hour;
  await Promise.all([refresh(), refresh()]);
  await sweep();
  assert.deepEqual(allCards(), []);
  const asked = wakes('blocker-todo');
  step('ignored blocker: no card after two hours; the step wakes Neo', asked);
  assert(asked.length >= 1);
  assert(asked.every((text) => text.includes('(blocker-todo): its worker failed or needs the human (')));

  evidence.passed = true;
  console.log('PASS: on the real daemon a ready check-only step, a twice-failed start and an ignored blocker open no card and reach Neo instead.');
} catch (error) { evidence.error = String(error); throw error; }
finally { await close(); Date.now = realNow; evidence.resourcesClosed = true; writeFileSync(join(run, 'evidence/result.json'), JSON.stringify(evidence, null, 2)); }
