process.env.HYPERNEO_SPACE ??= 'on';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
for (const name of ['home', 'data', 'evidence', 'bin']) mkdirSync(join(run, name), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
process.env.PATH = `${join(run, 'bin')}:${process.env.PATH}`;
const evidence: Record<string, any> = { operations: [] };
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let ws: WebSocket | undefined;
async function open() {
  app = await createDaemonApp({ config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false });
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  ws = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`, join(run, 'data/local-rpc.credential'));
  await new Promise<void>((done, fail) => { ws!.onopen = () => done(); ws!.onerror = () => fail(new Error('connect')); });
}
const rpc = (name: string, input: unknown = {}) => new Promise<any>((done, fail) => {
  const id = crypto.randomUUID();
  const timer = setTimeout(() => fail(new Error(`RPC timeout: ${name}`)), 15000);
  const socket = ws!;
  const receive = (event: MessageEvent) => {
    const reply = JSON.parse(String(event.data));
    if (reply.id !== id && reply.requestId !== id) return;
    socket.removeEventListener('message', receive);
    clearTimeout(timer); evidence.operations.push({ name, input, reply });
    if (reply.error) fail(new Error(JSON.stringify(reply.error))); else done(reply.data);
  };
  socket.addEventListener('message', receive);
  socket.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method: 'operation.invoke', data: { name, input }, timestamp: new Date().toISOString(), version: '1.0.0' }));
});
try {
  await open();
  const ownerSessionId = (await rpc('neo.open')).sessionId;
  const db = app!.db.getDatabase();
  const matters = new NeoAskTodoRepository(db);
  const ask = matters.openMatter({
    id: 'synthetic-ask', sessionId: ownerSessionId, projectId: null, originMessageId: null,
    title: 'Guide', request: 'Publish the guide', createdAt: Date.now(),
  });
  const create = () => rpc('goal.session.create', {
    planner: { provider: 'anthropic', model: 'sonnet', effort: 'off' },
    sink: { id: 'neo.todo', settings: {} }, ownerSessionId, askId: ask.id,
    title: 'Independent guide', doneTest: 'Guide published',
  });
  const replies = await Promise.all([create(), create()]);
  const accepted = replies.filter((reply) => reply.accepted);
  assert.equal(accepted.length, 1, JSON.stringify(replies));
  assert.match(replies.find((reply) => !reply.accepted).reason, /^ask_has_goal:/);
  const input = { ownerSessionId, goalId: accepted[0].goal.id };
  evidence.storage = {
    spaceGoals: db.prepare('SELECT COUNT(*) AS n FROM space_goals').get(),
    spaceEvents: db.prepare('SELECT COUNT(*) AS n FROM space_goal_events').get(),
    hasNeoGoals: !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='neo_goals'").get(),
  };
  assert.deepEqual(evidence.storage, { spaceGoals: { n: 0 }, spaceEvents: { n: 0 }, hasNeoGoals: true });
  evidence.ask = { ask: matters.getMatter(ask.id) };
  assert.equal(evidence.ask.ask.goalId, input.goalId);
  const insert = db.prepare('INSERT INTO goal_journal (id, goal_id, run_id, session_id, done, effect, evidence, worked, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (let i = 0; i < 10; i++) insert.run(crypto.randomUUID(), input.goalId, `run-${i}`, ownerSessionId, `Cycle ${i}`, 'Reader tried it', '[]', 'Examples', Date.now() + i);
  assert((await rpc('goal.session.update', { ...input, progress: 40 })).accepted);
  evidence.goal = await rpc('goal.session.get', input);
  evidence.journal = await rpc('goal.journal.list', input);
  assert.equal(evidence.goal.goal.progress, 40);
  assert.equal(evidence.journal.entries.length, 10);
  assert((await rpc('goal.session.update', { ...input, status: 'archived' })).accepted);
  assert((await rpc('goal.session.update', { ...input, status: 'active' })).accepted);
  evidence.beforeReopen = await rpc('goal.session.get', input);
  ws!.close(); await app!.cleanup(); app = undefined;
  await open();
  const retry = await create();
  assert.equal(retry.accepted, false);
  assert.match(retry.reason, /^ask_has_goal:/);
  const listed = await rpc('goal.session.list', { ownerSessionId, includeClosed: true });
  assert.deepEqual(listed.goals.map(({ id }: { id: string }) => id), [input.goalId]);
  evidence.reopened = await rpc('goal.session.get', input);
  evidence.reopenedJournal = await rpc('goal.journal.list', input);
  evidence.reopenedAsk = { ask: new NeoAskTodoRepository(app!.db.getDatabase()).getMatter(evidence.ask.ask.id) };
  assert.equal(evidence.reopenedAsk.ask.goalId, input.goalId);
  evidence.foreignKeys = app!.db.getDatabase().prepare('PRAGMA foreign_key_check').all();
  assert.deepEqual(evidence.reopened, evidence.beforeReopen);
  assert.equal(evidence.reopenedJournal.entries.length, 10);
  assert.deepEqual(evidence.foreignKeys, []);
  const settle = (status: 'done' | 'dropped') =>
    rpc('neo.matter.settle', { matterId: ask.id, status, outcome: 'One chapter written' });
  assert.match((await settle('done')).reason, /^goal_outstanding:/);
  assert((await rpc('goal.session.update', { ...input, status: 'paused' })).accepted);
  assert.match((await settle('dropped')).reason, /^goal_outstanding:/);
  assert.equal((await rpc('neo.matter.read', { matterId: ask.id })).entry.matter.status, 'open');
  assert((await rpc('goal.session.update', { ...input, status: 'archived' })).accepted);
  assert.equal((await settle('dropped')).matter.status, 'dropped');
  console.log('PASS: outstanding goal settlement refusals=2, closed after stopping=1');
  const retryMatter = new NeoAskTodoRepository(app!.db.getDatabase()).openMatter({
    id: 'retry-matter', sessionId: ownerSessionId, projectId: null, originMessageId: null,
    title: 'Follow adoption', request: 'Reach ten users', createdAt: Date.now(),
  });
  const request = {
    ownerSessionId, askId: retryMatter.id, title: 'Adoption', doneTest: 'Ten active users',
    mandateRef: 'mandate.md#adoption', mandateRev: 'revision-one',
    planner: { provider: 'anthropic', model: 'sonnet', effort: 'off' },
    sink: { id: 'neo.todo', settings: {} },
  };
  const accept = () => rpc('goal.session.create', request);
  const [original, duplicate] = await Promise.all([accept(), accept()]);
  assert(original.accepted);
  assert.deepEqual(duplicate, original, 'the second tap lost the original receipt');
  const { askId: _existing, ...draft } = request;
  const newMatterId = crypto.randomUUID();
  const store = new NeoAskTodoRepository(app!.db.getDatabase());
  const questionId = crypto.randomUUID();
  store.askQuestion(questionId, { sessionId: ownerSessionId }, {
    text: 'Track this change?', kind: 'yesno', options: null, multiple: false, noLabel: null, yesLabel: null,
  }, Date.now());
  assert(store.matterProposals.writeMatterProposal({
    questionId,
    draft: { projectId: null, goalId: null, sourcePlan: null, topic: null,
      title: 'Review example/project#8', request: 'Track the review outcome' },
  }));
  const pending = await rpc('goal.session.create', {
    ...draft, newMatterId: crypto.randomUUID(), title: 'Follow https://github.com/example/project/pull/8',
  });
  assert.match(pending.reason, /^ask_open:/);
  assert.equal(store.getQuestion(questionId)?.state, 'open');
  console.log('PASS: the pending proposal remained open and no goal was created for it');
  draft.title = 'Follow https://github.com/example/project/pull/7';
  const createNew = (stepLimit = 1) => rpc('goal.session.create', { ...draft, newMatterId, stepLimit });
  const observer = new MessageHub({ defaultSessionId: 'global' });
  const transport = new WebSocketClientTransport({ createSocket: createLocalSocket, url: `ws://127.0.0.1:${app!.server.port}/ws` });
  observer.registerTransport(transport);
  const first = await (async () => {
    await transport.connect();
    try {
      await observer.request('system.health', {});
      const reads: Promise<{ entry: { matter: { goalId: string } } }>[] = [];
      observer.onEvent('neo.changed', () => {
        reads.push(observer.request('operation.invoke', { name: 'neo.matter.read', input: { matterId: newMatterId } }));
      });
      const [created, duplicate] = await Promise.all([createNew(), createNew()]);
      assert(created.accepted);
      assert.deepEqual(created, duplicate);
      await observer.request('system.health', {});
      assert.equal(reads.length, 1, 'expected one neo.changed on the other client');
      assert.equal((await reads[0]).entry.matter.goalId, created.goal.id);
      console.log('PASS: the second client refreshed once and saw the committed goal link');
      return created;
    } finally {
      await transport.close();
    }
  })();
  ws!.close(); await app!.cleanup(); app = undefined;
  await open();
  assert.deepEqual(await createNew(), first);
  assert.equal(first.goal.stepLimit, 1);
  assert.match((await createNew(2)).reason, /^matter_taken:/);
  const persisted = await rpc('goal.session.get', { ownerSessionId, goalId: first.goal.id });
  assert.equal(persisted.goal.stepLimit, 1);
  console.log('PASS: the step limit survived restart and could not increase on retry');
  const linked = (await rpc('neo.matter.read', { matterId: newMatterId })).entry.matter;
  assert.equal(linked.goalId, first.goal.id);
  assert.equal(linked.title, draft.title);
  const other = await rpc('goal.session.create', {
    ...draft, newMatterId: crypto.randomUUID(), title: 'Check example/project#7',
  });
  assert.equal(other.accepted, false, 'a second matter opened for the same work');
  assert.match(other.reason, /^ask_open:/);
  console.log('PASS: a different preview ID could not duplicate the same tracked work');
  const conflict = await rpc('goal.session.create', { ...draft, newMatterId, stepLimit: 1, title: 'Different' });
  assert.match(conflict.reason, /^matter_taken:/);
  console.log('PASS: one new matter and goal survived concurrent acceptance and restart');
  assert.deepEqual(await accept(), original);
  const changed = await rpc('goal.session.create', { ...request, mandateRev: 'revision-two' });
  assert.match(changed.reason, /^ask_has_goal:/);
  const after = await rpc('goal.session.list', { ownerSessionId, includeClosed: true });
  assert.deepEqual(after.goals.map(({ id }: { id: string }) => id).sort(), [input.goalId, original.goal.id, first.goal.id].sort());
  console.log('PASS: two taps and a restart returned one goal, a revised mandate was refused');
  console.log(`PASS: standalone goal, retained journal, archive and reopen, and daemon restart. ${run}/evidence/neo-standalone-goals.json`);
} finally {
  writeFileSync(join(run, 'evidence/neo-standalone-goals.json'), JSON.stringify(evidence, null, 2));
  ws?.close(); await app?.cleanup();
}
