import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
import { seedHistoricalAsk } from './accepted-ask-fixtures.ts';
process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { NEO_HUMAN_STEP, NEO_RETRIES_EXHAUSTED, NEO_WORKER_BLOCKER, neoDaemonCardDraft } from '../../../packages/daemon/src/lib/neo/daemon-cards.ts';
import { openHumanCard } from '../../../packages/daemon/src/lib/neo/human-card.ts';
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
const human = async (questionId: string, answer: string) => {
  const outcome = await invokeOperation(registry(), 'neo.question.answer', { questionId, answer: [answer] }, { source: 'rpc', principal: 'local' });
  step(`the human answers ${answer}`, outcome);
  assert.equal(outcome.kind, 'completed', JSON.stringify(outcome));
};
const cards = (cause: string) => app!.db.getDatabase().prepare('SELECT id, state, todos, options, text, document FROM neo_questions WHERE cause = ? ORDER BY created_at').all(cause) as { id: string; state: string; todos: string; options: string; text: string; document: string | null }[];
const openCards = (cause: string) => cards(cause).filter((card) => card.state === 'open');
const state = (id: string) => service!.todos.getTodo(id)?.state;
const refresh = () => service!.refreshDriverWork();
const settle = async (id: string, expected: string) => {
  for (let tries = 0; tries < 20 && state(id) !== expected; tries++) { await refresh(); await new Promise((done) => setTimeout(done, 50)); }
  assert.equal(state(id), expected, `${id} becomes ${expected}`);
};
try {
  await open();
  await app!.db.createSession({ id: root, title: 'Synthetic daemon card owner', workspacePath: join(run, 'workspace'), createdAt: new Date(start).toISOString(), lastActiveAt: new Date(start).toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  new NeoRepository(app!.db.getDatabase()).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });

  const allCards = () => app!.db.getDatabase().prepare('SELECT cause, state FROM neo_questions').all() as { cause: string; state: string }[];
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

  service!.todos.addTodo('legacy-todo', 'checks', { title: 'Old card step', doneWhen: 'Done', check: evidenceCheck, instruction: null, named: null, dependsOn: [] }, start);
  const legacy = openHumanCard(service!.todos, 'legacy-card', 'checks', { ...neoDaemonCardDraft(NEO_HUMAN_STEP, [service!.todos.getTodo('legacy-todo')!]), todoId: 'legacy-todo' }, clock);
  await human(legacy.id, 'Mark done');
  await close(); await open();
  await settle('legacy-todo', 'done');
  step('daemon card open from before: its answer is still carried out after a restart', { card: service!.todos.getQuestion(legacy.id), todo: service!.todos.getTodo('legacy-todo') });

  seedHistoricalAsk(service!.todos, root, { title: 'Synthetic failing start', sourcePlan: null, request: 'Start on a missing daemon' });
  const ask = await neo('neo.matter.propose', { title: 'Synthetic failing start', sourcePlan: null, request: 'Start on a missing daemon' });
  assert.equal(ask.ok, true, JSON.stringify(ask));
  const added = await neo('neo.todo.add', { askId: ask.matter.id, title: 'Remote step', plan: false, after: [], instruction: 'Synthetic instruction', check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'never-written') } }, target: { verb: 'start', adapter: 'hyperneo', place: { daemon: 'synthetic-missing-daemon', machine: 'synthetic-machine', name: 'synthetic', folder: join(run, 'workspace') } } });
  step('failed start: add', added);
  assert.equal(added.ok, true, JSON.stringify(added));
  const failing = added.todo.id as string;
  await refresh();
  const retries = (app!.db.getDatabase().prepare('SELECT retries FROM neo_todo_sessions WHERE todo_id = ?').get(failing) as { retries: number }).retries;
  assert.equal(retries, 2);
  assert.deepEqual(allCards().filter((card) => card.cause !== 'human_step'), []);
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
  assert.deepEqual(allCards().filter((card) => card.cause === 'worker_blocker'), []);
  const asked = wakes('blocker-todo');
  step('ignored blocker: no card after two hours; the step wakes Neo', asked);
  assert(asked.length >= 1);
  assert(asked.every((text) => text.includes('(blocker-todo): its worker failed or needs the human (')));

  service!.todos.openMatter({ id: 'legacy', sessionId: root, projectId: null, originMessageId: null, title: 'Synthetic cards open at deploy', sourcePlan: null, request: 'Close old cards', createdAt: clock });
  const todo = (id: string, change: Record<string, unknown> = {}) => service!.todos.addTodo(id, 'legacy', { title: id, doneWhen: 'Done', check: null, instruction: 'Do it', named: null, dependsOn: [], approvedAt: clock, ...change }, clock);
  const oldCard = (cause: string, ids: string[], options?: string[]) => openHumanCard(service!.todos, crypto.randomUUID(), 'legacy', { ...neoDaemonCardDraft(cause as typeof NEO_HUMAN_STEP, ids.map((id) => service!.todos.getTodo(id)!)), todoId: ids[0], ...(options ? { options } : {}) }, clock);
  const failedAt = clock;
  const fail = (id: string) => service!.todos.updateTodo(service!.todos.getTodo(id)!, { state: 'blocked', blockedBy: 'failure', blockedReason: 'Synthetic start failed' }, failedAt);
  fail(todo('still-neo').id);
  const stillNeo = oldCard(NEO_RETRIES_EXHAUSTED, ['still-neo']);
  todo('done-step', { check: evidenceCheck, instruction: null });
  const doneCard = oldCard(NEO_HUMAN_STEP, ['done-step']);
  service!.todos.updateTodo(todo('removed-step'), { state: 'blocked', blockedBy: 'waiting', wait: { since: clock }, blockedReason: 'Synthetic question' }, clock);
  const removedCard = oldCard(NEO_WORKER_BLOCKER, ['removed-step']);
  fail(todo('covered-step').id);
  const coveredCard = oldCard(NEO_RETRIES_EXHAUSTED, ['covered-step']);
  service!.todos.askQuestion('neo-own-card', 'legacy', { text: 'Which host should it use?', kind: 'choice', options: ['Staging', 'Production'], multiple: false, noLabel: null, yesLabel: null, todos: ['covered-step'] }, clock);
  fail(todo('held-step').id);
  const heldCard = oldCard(NEO_RETRIES_EXHAUSTED, ['held-step']);
  for (const id of ['gone-a', 'gone-b']) service!.todos.updateTodo(todo(id), { state: 'removed', reason: 'Synthetic removal' }, clock);
  todo('continue-step', { check: evidenceCheck, instruction: null, dependsOn: ['gone-a'] });
  todo('drop-step', { check: evidenceCheck, instruction: null, dependsOn: ['gone-b'] });
  const removal = (dependent: string, gone: string) => openHumanCard(service!.todos, crypto.randomUUID(), 'legacy', { text: `"${gone}" was removed. Continue "${dependent}" without it, or remove this step too?`, kind: 'choice', options: ['Continue', 'Remove these'], multiple: false, noLabel: null, yesLabel: null, todos: [dependent, gone], cause: 'removed_prerequisite' }, clock);
  const continueCard = removal('continue-step', 'gone-a');
  const dropCard = removal('drop-step', 'gone-b');
  const cases = ['still-neo', 'done-step', 'removed-step', 'covered-step', 'held-step', 'continue-step', 'drop-step'];
  const counts = () => Object.fromEntries(cases.map((id) => [id, wakes(id).length]));
  clock += 5 * hour;
  await sweep();
  assert.deepEqual(counts(), Object.fromEntries(cases.map((id) => [id, 0])));
  step('cards open at deploy: every todo they cover stays the human’s, no wake', counts());
  await human(stillNeo.id, 'Retry');
  await human(doneCard.id, 'Mark done');
  await human(removedCard.id, 'Remove');
  await human(coveredCard.id, 'Retry');
  const held = await invokeOperation(registry(), 'neo.question.hold', { questionId: heldCard.id, held: true, requestId: crypto.randomUUID() }, { source: 'rpc', principal: 'local' });
  assert.equal(held.kind, 'completed', JSON.stringify(held));
  await human(continueCard.id, 'Continue');
  await human(dropCard.id, 'Remove these');
  await refresh(); await refresh();
  await settle('done-step', 'done');
  await settle('removed-step', 'removed');
  clock += 30 * 60_000;
  await sweep(); await sweep();
  const closed = { counts: counts(), cards: Object.fromEntries([['still-neo', stillNeo], ['held-step', heldCard], ['covered-step', coveredCard]].map(([id, card]) => [id, service!.todos.getQuestion((card as { id: string }).id)?.state])), rows: Object.fromEntries(['continue-step', 'drop-step'].map((id) => [id, [service!.todos.getTodo(id)?.state, service!.todos.getTodo(id)?.dependsOn]])) };
  step('cards closed: the failed todo and the continued check-only step are on one list, once, though the sweep ran four times', closed);
  assert.deepEqual(closed.counts, { 'still-neo': 1, 'done-step': 0, 'removed-step': 0, 'covered-step': 0, 'held-step': 0, 'continue-step': 1, 'drop-step': 0 });
  assert(wakes('continue-step')[0]!.includes('(continue-step): it has no instruction ('), 'the continued check-only step is Neo’s to give an instruction');
  assert.deepEqual(closed.rows, { 'continue-step': ['todo', []], 'drop-step': ['removed', ['gone-b']] });
  assert.equal(service!.todos.getQuestion(heldCard.id)?.state, 'open');
  assert.equal(service!.todos.getTodo('covered-step')?.blockedBy, 'failure', 'it is still failed, and Neo’s own card still covers it');
  assert.equal(service!.todos.getQuestion('neo-own-card')?.state, 'open');
  clock = failedAt + 6 * hour;
  await sweep();
  assert.equal(wakes('still-neo').length, 2, 'the unchanged list returns after 30 minutes');
  clock = failedAt + 24 * hour - 1;
  await sweep();
  assert.equal(wakes('still-neo').length, 3);
  assert(!allCards().some((card) => card.cause?.includes('still-neo')), 'no overdue card before one day');
  step('the still-Neo todo stays on the list each time it is shown', counts());
  evidence.passed = true;
  console.log('PASS: on the real daemon a ready check-only step, a twice-failed start and an ignored blocker open no card and reach Neo instead; a daemon card open from before still has its answer carried out.');
} catch (error) { evidence.error = String(error); throw error; }
finally { await close(); Date.now = realNow; evidence.resourcesClosed = true; writeFileSync(join(run, 'evidence/result.json'), JSON.stringify(evidence, null, 2)); }
