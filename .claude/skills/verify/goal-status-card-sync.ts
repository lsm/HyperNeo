import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { insertGoalQuestion } from '../../../packages/daemon/src/storage/repositories/goal-round-worker.ts';
import { GoalRoundRepository } from '../../../packages/daemon/src/storage/repositories/goal-round-repository.ts';
import { SessionGoalRepository } from '../../../packages/daemon/src/storage/repositories/session-goal-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import type { NeoQuestion } from '../../../packages/shared/src/types/neo-ask.ts';

const run = resolve(process.argv[2]);
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
assert(!existsSync(data));
mkdirSync(join(run, 'evidence'));
copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin/gh'));
const evidence: unknown[] = [];
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(data, 'daemon.db'), workspaceRoot: run }),
    disableWorktrees: true,
  },
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (url) => createLocalSocket(url, join(data, 'local-rpc.credential')),
});
try {
  hub.registerTransport(transport);
  await transport.initialize();
  const call = <T>(name: string, input: unknown = {}) =>
    hub.request<T>('operation.invoke', { name, input });
  const { sessionId: ownerSessionId } = await call<{ sessionId: string }>('neo.open');
  assert(ownerSessionId);
  const db = app.db.getDatabase();
  const { id: goalId } = new SessionGoalRepository(db).create(
    ownerSessionId,
    { title: 'Market the guide', doneTest: 'Ten readers a week' },
    Date.now()
  );
  const questionId = crypto.randomUUID();
  insertGoalQuestion(db, { goalId, id: questionId, text: 'Which city first?', askedAt: Date.now() });
  const card = async (id: string) =>
    (await call<{ question?: NeoQuestion }>('neo.question.get', { questionId: id })).question;
  const observe = async (state: NeoQuestion['state'], findId: () => Promise<string | undefined>) => {
    const deadline = Date.now() + 10_000;
    do {
      const id = await findId();
      const question = id ? await card(id) : undefined;
      if (question?.state === state) {
        evidence.push(question);
        return question;
      }
      await setTimeout(100);
    } while (Date.now() < deadline);
    assert.fail(`Card did not become ${state}`);
  };
  const edit = async (status: string) => {
    const reply = await call<{ accepted: boolean; goal?: { status: string } }>('goal.session.update', {
      ownerSessionId, goalId, status,
    });
    evidence.push(reply);
    assert(reply.accepted);
    assert.equal(reply.goal?.status, status);
  };
  const original = await observe('open', async () => questionId);
  const check = crypto.randomUUID();
  const round = crypto.randomUUID();
  const time = Date.now();
  db.prepare(`INSERT INTO goal_rounds (id, goal_id, number, started_at, ended_at, observed_revision, event_cursor, outcome, note, measure)
    VALUES (?, ?, 1, ?, ?, 1, 0, 'ask', '', ?)`).run(round, goalId, time, time,
    JSON.stringify({ observed: 'Ten readers this week', verdict: 'met', from: [1] }));
  insertGoalQuestion(db, { goalId, id: check, text: 'Is this done?', askedAt: time, purpose: 'confirm', roundId: round });
  await observe('open', async () => check);
  const standard = async (doneTest: string) => {
    const reply = await call<{accepted:boolean}>('goal.session.update', {ownerSessionId, goalId, doneTest});
    assert(reply.accepted);
  };
  await standard('Ten readers a week');
  assert.equal((await card(check))?.state, 'open');
  await standard('Twenty readers a week');
  const late = await call<{ok:boolean}>('neo.question.answer', {questionId:check, answer:'yes'});
  evidence.push(late);
  assert.equal(late.ok, false, JSON.stringify(late));
  assert.equal((await card(check))?.state, 'retired');
  assert.equal((await card(questionId))?.state, 'open');
  const visible = await call<{questions:{id:string}[]}>('goal.state.get',{goalId});
  assert(!visible.questions.some(q => q.id === check));
  console.log('PASS a changed standard retired only the outdated confirmation and refused its old button');
  const reread = crypto.randomUUID();
  const fresh = crypto.randomUUID();
  const goals = new SessionGoalRepository(db);
  const before = goals.get(goalId)!.revision;
  db.prepare(`INSERT INTO goal_rounds (id, goal_id, number, session_id, started_at, observed_revision, event_cursor)
    VALUES (?, ?, 2, ?, ?, ?, (SELECT MAX(seq) FROM goal_events WHERE goal_id = ?))`)
    .run(reread, goalId, reread, Date.now(), before, goalId);
  await standard('Thirty readers a week');
  const ask = (revision: number) => new GoalRoundRepository(db).act({
    roundId: reread, sessionId: reread, revision, action: 'ask', now: Date.now(), by: 'planner',
    note: 'Checked', summary: 'Thirty readers', steps: [],
    question: { id: fresh, text: 'Is this done?' },
    measure: { observed: 'Thirty readers this week', verdict: 'met', from: [1] },
  });
  assert.match((await ask(before)) ?? '', /^goal_changed/);
  assert.equal(await ask(goals.get(goalId)!.revision), null);
  const refreshed = await call<{questions:{id:string}[]}>('goal.state.get',{goalId});
  assert(refreshed.questions.some(q => q.id === fresh), 'Fresh confirmation hidden after re-reading the standard');
  await observe('open', async () => fresh);
  await standard('Forty readers a week');
  assert.equal((await card(fresh))?.state, 'retired');
  console.log('PASS a re-read in the same round produced a visible card until the next edit');
  await edit('paused');
  assert.equal((await card(questionId))?.state, 'open');
  await edit('archived');
  const retired = await observe('retired', async () => questionId);
  assert.equal(retired.retiredReason, 'the goal was stopped');
  await edit('active');
  const reopened = await observe('open', async () => {
    const { questions } = await call<{ questions: { id: string; cardId: string | null }[] }>(
      'goal.state.get', { goalId }
    );
    const id = questions.find((question) => question.id === questionId)?.cardId;
    return id && id !== questionId ? id : undefined;
  });
  assert.equal(reopened.text, original.text);
  await edit('completed');
  await observe('retired', async () => reopened.id);
  console.log('Card states observed: open, open after pause, retired after archive, open after resume, retired after completion');
} finally {
  writeFileSync(join(run, 'evidence/card-states.json'), JSON.stringify(evidence, null, 2));
  await transport.close();
  await app.cleanup();
}

const route = spawnSync(process.execPath, [
  'run', 'system-map', 'routes',
  'packages/daemon/src/lib/goals/session-goal-operations.ts', 'updateSessionGoal',
], { encoding: 'utf8' });
writeFileSync(join(run, 'evidence/route.txt'), route.stdout + route.stderr);
console.log(route.stdout + route.stderr);
assert.equal(route.status, 0, 'The goal update route must be describable');
assert.match(route.stdout, /^goal\.session\.update /m);
assert.match(route.stdout, /^  planGoalCardSync \[pure\]/m);
assert.match(route.stdout, /^  syncGoalCards \[effect\]/m);
