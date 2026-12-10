process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createNeoTodoSink } from '../../../packages/daemon/src/lib/neo/goal-sink.ts';
import { proposalQuestionId } from '../../../packages/daemon/src/lib/neo/proposal.ts';
import { NeoService } from '../../../packages/daemon/src/lib/neo/service.ts';
import { type NeoSessionNotice, neoSessionKey } from '../../../packages/daemon/src/lib/neo/session-watch.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoMatterRepository } from '../../../packages/daemon/src/storage/repositories/neo-matter-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { SessionGoalRepository } from '../../../packages/daemon/src/storage/repositories/session-goal-repository.ts';
import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import type { NeoAsk, NeoTodo } from '../../../packages/shared/src/types/neo-ask.ts';
import { neoOperationDoor } from './neo-operation-door.ts';

const [mode, directory] = process.argv.slice(2);
assert.equal(mode, 'verify');
const run = resolve(directory);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const path of ['workspace', 'bin', 'evidence']) mkdirSync(join(run, path), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

type Receipt = { ok: boolean; reason?: string; todo?: NeoTodo; proposal?: { questionId: string }; todos?: { id: string }[] };
const HOUR = 60 * 60 * 1000;
const root = 'neo:10000000-0000-4000-8000-000000012969';
const accepted: Record<string, unknown> = {};
let notices: NeoSessionNotice[] = [];
const trackable = Object.getOwnPropertyDescriptor(NeoService.prototype, 'trackableNotices')!;
Object.defineProperty(NeoService.prototype, 'trackableNotices', { configurable: true, get: () => notices });
const writerAddPacks = NeoMatterRepository.prototype.writerAddPacks;
const app = await createDaemonApp({
  config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true, disableGoalProcessing: true },
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({ createSocket: createLocalSocket, url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false });
hub.registerTransport(transport);
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  await transport.initialize();
  const db = app.db.getDatabase();
  const store = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  for (const id of [root, 'other-neo'])
    await app.db.createSession({ id, title: 'Synthetic placement', workspacePath: join(run, 'workspace'), createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });

  const neo = neoOperationDoor(app, root) as (name: string, input: unknown) => Promise<Receipt>;
  const human = <T = Receipt>(name: string, input: unknown) => hub.request<T>('operation.invoke', { name, input });
  const draft = (title: string, patch: object = {}) => ({
    title, instruction: 'Observe the synthetic result.', plan: false, after: [],
    check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'not-created') } }, ...patch,
  });
  const add = (title: string, patch: object = {}) => neo('neo.todo.add', withTodoOperationWork('neo.todo.add', draft(title, patch)));
  const propose = (title: string, todos: object[]) =>
    neo('neo.matter.propose', withTodoOperationWork('neo.matter.propose', { title, request: title, sourcePlan: null, todos }));
  const card = async (matterId: string) =>
    (await human<{ entry: { matter: NeoAsk; todos: NeoTodo[]; questions: unknown[] } }>('neo.matter.read', { matterId })).entry;
  const matter = (id: string, patch: Partial<NeoAsk> = {}) =>
    store.openMatter({ id, sessionId: root, projectId: null, topic: 'Release', originMessageId: `neo-track:${id}`, title: id, request: id, createdAt: 1, ...patch });
  const step = (id: string, askId: string, finishedAgo?: number, patch: object = {}) => {
    const todo = store.addTodo(id, askId, { title: id, doneWhen: 'Finished', check: null, named: null, instruction: null, ...patch }, 1);
    if (finishedAgo === undefined) return todo;
    const at = Date.now() - finishedAgo;
    return store.updateTodo(todo, { state: 'done', startedAt: at, finishedAt: at }, at);
  };
  const tables = () =>
    db.prepare('SELECT (SELECT COUNT(*) FROM neo_matters) AS matters, (SELECT COUNT(*) FROM neo_todos) AS todos, (SELECT COUNT(*) FROM neo_todo_sessions) AS bound, (SELECT COUNT(*) FROM neo_questions) AS cards').get() as Record<string, number>;
  const placed = (receipt: Receipt) => {
    assert(receipt.ok && receipt.todo, JSON.stringify(receipt));
    return receipt.todo;
  };
  const refused = async (code: string, act: () => Promise<Receipt>) => {
    const before = tables();
    const receipt = await act();
    assert.equal(receipt.ok, false, JSON.stringify(receipt));
    assert.equal(receipt.reason?.split(':')[0], code, receipt.reason);
    assert.deepEqual(tables(), before, `${code} must write nothing`);
    return receipt.reason;
  };
  const opensOwn = async (receipt: Receipt, from: string) => {
    const todo = placed(receipt);
    const entry = await card(todo.askId);
    assert.equal(entry.matter.originMessageId, `todo:${from}`);
    assert.deepEqual(entry.questions, []);
    return entry;
  };

  const notes = matter('release-notes');
  step('write-notes', notes.id);
  const cards = tables().cards;
  const joined = placed(await add('Check the notes', { after: ['write-notes'] }));
  assert.equal(joined.askId, notes.id);
  assert.deepEqual(joined.dependsOn, ['write-notes']);
  assert.equal(tables().cards, cards);
  accepted.unfinishedStepJoins = { matter: joined.askId, cards: 0 };

  
  db.exec("INSERT INTO neo_concerns (id, title, summary, context, revision, created_at, updated_at) VALUES ('project:synthetic', 'Synthetic', '', '', 1, 1, 1)");
  matter('old-release', { projectId: 'project:synthetic' });
  step('publish', 'old-release', 48 * HOUR);
  const opened = await opensOwn(await add('Fix the published date', { after: ['publish'] }), 'publish');
  assert.equal(opened.matter.projectId, 'project:synthetic');
  assert.equal(opened.matter.topic, (await card('old-release')).matter.topic);
  assert.equal(opened.matter.request, 'Follows publish (publish).');
  assert.equal(tables().cards, cards);
  accepted.oldStepOpens = { title: opened.matter.title, request: opened.matter.request, sameProject: true, cards: 0 };
  const second = placed(await add('Fix the published link', { after: ['publish'] }));
  assert.equal(second.askId, opened.matter.id);
  assert((await human('neo.matter.settle', { matterId: opened.matter.id, status: 'dropped', outcome: 'No longer wanted' })).ok);
  accepted.secondFollowerShares = await refused('follow_up_settled', () => add('Too late', { after: ['publish'] }));

  matter('under-way');
  step('finished-step', 'under-way', HOUR);
  accepted.unrelatedAfter = await refused('not_in_matter', () => add('Unrelated', { askId: 'under-way' }));

  const proposal = await propose('Tidy the guide', []);
  assert(proposal.ok && proposal.proposal, JSON.stringify(proposal));
  assert((await human('neo.question.answer', { questionId: proposal.proposal.questionId, answer: 'yes' })).ok);
  const guide = store.listOpenMatters().find(({ title }) => title === 'Tidy the guide')!;
  for (const title of ['Draft', 'Check']) assert.equal(placed(await add(title, { askId: guide.id })).askId, guide.id);
  const looped = await propose('Tidy the guide', [draft('Publish'), draft('Announce', { after: [0] })]);
  assert(looped.ok, JSON.stringify(looped));
  const steps = (await card(guide.id)).todos;
  assert.deepEqual(steps.map(({ title }) => title), ['Draft', 'Check', 'Publish', 'Announce']);
  store.updateTodo(store.getTodo(steps[0].id)!, { state: 'done', startedAt: Date.now(), finishedAt: Date.now() }, Date.now());
  accepted.batchUnwritten = await refused('not_in_matter', () =>
    propose('Tidy the guide', [draft('Next', { after: [steps[0].id] }), draft('Unrelated')]));
  accepted.afterYes = { addedByAskId: 2, addedByPropose: 2 };

  accepted.nothingNamed = await refused('proposal_required', () => add('A new idea'));

  const unagreed: Record<string, unknown> = {};
  const dropped = matter('dropped');
  step('dropped-step', 'dropped', 48 * HOUR);
  store.settleMatter(dropped, 'dropped', 'Not wanted', Date.now());
  matter('legacy', { originMessageId: null });
  step('legacy-step', 'legacy', 48 * HOUR);
  store.askQuestion(proposalQuestionId('legacy'), 'legacy', { text: 'Start it?', kind: 'yesno', options: null, multiple: false, noLabel: null, yesLabel: null }, 1);
  matter('session-request', { originMessageId: 'session-message' });
  step('reply', 'session-request', 48 * HOUR, { named: { requestFrom: 'synthetic-worker' } });
  for (const answer of ['no', 'yes']) {
    matter(`relay-${answer}`);
    step(`relay-${answer}-old`, `relay-${answer}`, 48 * HOUR);
    const question = store.askQuestion(`relay-${answer}-card`, `relay-${answer}`, { text: 'Change the plan?', kind: 'yesno', options: null, multiple: false, noLabel: null, yesLabel: null, cause: 'relay-session-proposal' }, 1);
    const pressed = await human('neo.question.answer', { questionId: question.id, answer });
    assert(pressed.ok, JSON.stringify(pressed));
    assert.equal(store.getQuestion(question.id)?.answeredBy, 'button');
  }
  for (const id of ['dropped-step', 'legacy-step', 'reply', 'relay-no-old', 'relay-yes-old'])
    unagreed[id] = await refused('not_authorized', () => add('Continue it', { after: [id] }));
  accepted.unagreedSources = unagreed;

  matter('relay-live');
  step('relay-live-step', 'relay-live');
  store.askQuestion('relay-live-card', 'relay-live', { text: 'Change the plan?', kind: 'yesno', options: null, multiple: false, noLabel: null, yesLabel: null, cause: 'relay-session-proposal' }, 1);
  const goal = new SessionGoalRepository(db).create(root, { title: 'Synthetic goal', doneTest: 'Observed' }, 1);
  matter('goal-only', { originMessageId: null, goalId: goal.id });
  step('goal-only-step', 'goal-only');
  accepted.liveUnagreed = {
    after: await refused('not_authorized', () => add('Continue it', { after: ['relay-live-step'] })),
    askId: await refused('not_authorized', () => add('Continue it', { askId: 'relay-live' })),
    goalLinkOnly: await refused('not_authorized', () => add('Continue it', { after: ['goal-only-step'] })),
  };

  const ref = { adapter: 'hyperneo', id: 'synthetic-tracked' };
  notices = [{ key: neoSessionKey(ref), ref, title: 'Tracked session', kind: 'needs_you', at: 1, link: '/session/synthetic-tracked' } as NeoSessionNotice];
  assert((await human('neo.session.track', { key: notices[0].key })).ok);
  const tracked = store.listOpenMatters().find(({ title }) => title === 'Tracked session')!;
  const [follows] = store.listTodos(tracked.id);
  assert.equal(follows.state, 'doing');
  assert.equal(placed(await add('Fix the session result', { after: [follows.id] })).askId, tracked.id);
  store.updateTodo(store.getTodo(follows.id)!, { state: 'done', finishedAt: Date.now() - 48 * HOUR }, Date.now());
  const later = await opensOwn(await add('Fix it again', { after: [follows.id] }), follows.id);
  assert.notEqual(later.matter.id, tracked.id);
  accepted.trackedSession = { liveJoins: true, laterOpensOwn: true };

  matter('docs');
  step('docs-step', 'docs', 48 * HOUR);
  const stray = await opensOwn(await add('Rewrite the importer', { after: ['docs-step'] }), 'docs-step');
  const shown = await human<{ todoAsks: { ask?: NeoAsk; matter?: NeoAsk }[] }>('neo.snapshot', {});
  assert(JSON.stringify(shown.todoAsks).includes(stray.matter.id), 'the new matter must show as its own card');
  assert((await human('neo.matter.settle', { matterId: stray.matter.id, status: 'dropped', outcome: 'Dropped by the human' })).ok);
  assert.equal((await card(stray.matter.id)).matter.status, 'dropped');
  await refused('follow_up_settled', () => add('Rewrite it again', { after: ['docs-step'] }));
  accepted.unrelatedFollower = { opensOwnCard: true, dropStopsIt: true };

  matter('targets');
  store.updateTodo(step('never-started', 'targets'), { state: 'done', finishedAt: Date.now() - 48 * HOUR }, 2);
  sessions.create('never-started', { verb: 'start', adapter: 'hyperneo' });
  store.updateTodo(step('no-target', 'targets'), { state: 'done', finishedAt: Date.now() - 48 * HOUR }, 2);
  accepted.targetNeverStarted = await refused('not_authorized', () => add('Continue it', { after: ['never-started'] }));
  await opensOwn(await add('Continue it', { after: ['no-target'] }), 'no-target');
  accepted.doneWithoutTargetOpens = true;

  matter('pull-request', { title: 'Land https://github.com/synthetic/demo/pull/7' });
  matter('review');
  step('review-step', 'review', 48 * HOUR);
  const keyed = placed(await add('Fix https://github.com/synthetic/demo/pull/7', { after: ['review-step'] }));
  assert.equal(keyed.askId, 'pull-request');
  accepted.samePullRequestJoins = true;

  matter('theirs', { sessionId: 'other-neo' });
  step('their-step', 'theirs');
  accepted.otherSession = {
    askId: await refused('not_owned', () => add('Join it', { askId: 'theirs' })),
    after: await refused('not_owned', () => add('Join it', { after: ['their-step'] })),
  };
  accepted.localWithoutInput = await refused('input_required', () =>
    human('neo.todo.add', withTodoOperationWork('neo.todo.add', draft('From a local call', { askId: notes.id }))));

  const races: Record<string, unknown> = {};
  for (const route of ['worker', 'fallback'])
    for (const door of ['add', 'propose']) {
      const id = `race-${route}-${door}`;
      const proposed = await propose(id, []);
      assert(proposed.ok && proposed.proposal);
      assert((await human('neo.question.answer', { questionId: proposed.proposal.questionId, answer: 'yes' })).ok);
      const racing = store.listOpenMatters().find(({ title }) => title === id)!;
      let raced = 0;
      NeoMatterRepository.prototype.writerAddPacks = async function () {
        raced++;
        store.settleMatter(store.getMatter(racing.id)!, 'done', 'Finished first', Date.now());
        return route === 'worker' ? writerAddPacks.call(this) : [];
      };
      try {
        const bind = { target: { verb: 'bind', ref: { adapter: 'hyperneo', id: 'other-neo' } } };
        races[id] = await refused('placement_changed', () =>
          door === 'add' ? add('Too late', { askId: racing.id, ...bind }) : propose(id, [draft('Too late', bind)]));
      } finally {
        NeoMatterRepository.prototype.writerAddPacks = writerAddPacks;
      }
      assert.equal(raced, 1);
      assert.deepEqual((await card(racing.id)).todos, []);
    }
  accepted.settledBeforeWrite = races;

  matter('plan-matter');
  step('plan-step', 'plan-matter', 72 * HOUR, { plan: true });
  const early = await neo('neo.matter.settle', { matterId: 'plan-matter', status: 'done', outcome: 'Built' });
  assert.equal(early.ok, false);
  const build = placed(await add('Build the plan', { after: ['plan-step'] }));
  assert.equal(build.askId, 'plan-matter');
  assert.deepEqual(build.dependsOn, ['plan-step']);
  store.updateTodo(store.getTodo(build.id)!, { state: 'done', startedAt: Date.now(), finishedAt: Date.now() }, Date.now());
  const settled = await neo('neo.matter.settle', { matterId: 'plan-matter', status: 'done', outcome: 'Built' });
  assert(settled.ok, JSON.stringify(settled));
  accepted.oldPlan = { settleBeforeStep: early.reason?.split(':')[0], stepJoins: true, settleAfterStep: 'done' };

  matter('goal-matter', { originMessageId: null });
  step('goal-earlier', 'goal-matter', 48 * HOUR);
  const sink = createNeoTodoSink(
    { askId: 'goal-matter', sessionId: root, target: { verb: 'bind', ref: { adapter: 'hyperneo', id: 'other-neo' } } } as never,
    { invoke: (name, input, caller) => invokeOperation(app.sessionManager.getOperationRegistry(), name, input, caller), todos: async (id) => store.listTodos(id), startPlace: () => null } as never
  );
  const submitted = await sink.submit({ stepId: 'goal-step', goalId: goal.id, title: 'Next goal step', doneWhen: 'Observed', instruction: 'Observe it.', plan: false });
  assert('ref' in submitted, JSON.stringify(submitted));
  assert.equal(store.getTodo(submitted.ref)?.askId, 'goal-matter');
  accepted.goalStepStays = true;
  accepted.passed = true;
} finally {
  NeoMatterRepository.prototype.writerAddPacks = writerAddPacks;
  Object.defineProperty(NeoService.prototype, 'trackableNotices', trackable);
  await transport.close();
  await app.cleanup();
  accepted.resourcesStopped = true;
  writeFileSync(join(run, 'evidence/todo-placement-wire.json'), JSON.stringify(accepted, null, 2).replaceAll(run, '<synthetic-run>'));
}
console.log(JSON.stringify(accepted, null, 1).replaceAll(run, '<synthetic-run>'));
