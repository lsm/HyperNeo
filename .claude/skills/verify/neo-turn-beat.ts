process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createNeoPlanContext } from '../../../packages/daemon/src/lib/neo/plan-context-pipeline.ts';
import { neoTurnContext } from '../../../packages/daemon/src/lib/neo/turn-context.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { finishNeoClones } from './finish-neo-clones.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const dir of ['workspace', 'bin', 'evidence']) mkdirSync(join(run, dir), { recursive: true });
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));
process.env.PATH = join(run, 'bin') + ':' + process.env.PATH;
globalThis.fetch = (() => {
  throw new Error('External HTTP is disabled');
}) as typeof fetch;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const at = Date.now();
const realNow = Date.now;
let clock = at;
Date.now = () => clock;
const evidence: Record<string, unknown> = { checks: [] };
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let service: ReturnType<typeof createNeoService> | undefined;
try {
  app = await createDaemonApp({
    config: {
      ...getConfig({
        port: 0,
        host: '127.0.0.1',
        dbPath: join(run, 'data/daemon.db'),
        workspaceRoot: join(run, 'workspace'),
      }),
      disableWorktrees: true,
      disableGoalProcessing: true,
    },
    verbose: false,
  });
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  evidence.port = app.server.port;
  service = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
  const db = app.db.getDatabase();
  const root = 'neo:00000000-0000-4000-8000-00000000b347';
  db.prepare(
    'INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(
    root,
    'Synthetic Neo',
    'general',
    join(run, 'workspace'),
    new Date(at).toISOString(),
    new Date(at).toISOString(),
    'active',
    '{}',
    '{}'
  );
  db.prepare("INSERT INTO neo_session_bindings (session_id, kind) VALUES (?, 'neo')").run(root);
  const { todos, todoSessions } = service;
  todos.openMatter({
    id: 'ask',
    sessionId: root,
    projectId: null,
    originMessageId: null,
    title: 'Synthetic ask',
    request: 'Synthetic work',
    createdAt: at,
  });
  const add = (id: string, when: number) =>
    todos.addTodo(
      id,
      'ask',
      {
        title: id,
        doneWhen: 'Observed',
        check: null,
        named: null,
        instruction: null,
        approvedAt: when,
        dependsOn: [],
      },
      when
    );
  for (let index = 0; index < 10; index++) add(`step-${index}`, at);
  const messages = () =>
    (
      db
        .prepare(
          `SELECT json_extract(payload, '$.message.message.content') AS text
             FROM job_queue WHERE queue = 'mailbox'
              AND json_extract(payload, '$.to.sessionId') = ? ORDER BY created_at, rowid`
        )
        .all(root) as { text: string }[]
    ).map((row) => String(row.text));
  const lists = () =>
    (
      db
        .prepare(
          `SELECT json_extract(payload, '$.message.message.content') AS text
             FROM job_queue WHERE queue = 'mailbox'
              AND (json_extract(payload, '$.to.sessionId') = ?
                OR json_extract(payload, '$.to.sessionId') LIKE 'neo:clone:%')
              ORDER BY created_at, rowid`
        )
        .all(root) as { text: string }[]
    )
      .map(({ text }) => String(text))
      .filter((text) => /^- (Todo|Ask) /m.test(text));
  const cards = () =>
    todos.listQuestions('ask').map(({ text, todos: covered, state, subject }) => ({
      step: subject && 'params' in subject ? subject.params.id : undefined,
      text,
      covered,
      state,
    }));
  const sweep = async (name: string, minutes: number) => {
    clock = at + minutes * MINUTE;
    await service!.sweepPacks();
    await service!.sweepPacks();
    await finishNeoClones(app!, service!);
    const seen = {
      name,
      minutes,
      lists: lists(),
      cards: cards(),
      finishedCards: ['finished-ask', 'follow-up-ask'].map((askId) => ({
        askId,
        cards: todos.listQuestions(askId).map(({ text, state }) => ({ text, state })),
      })),
    };
    (evidence.checks as unknown[]).push(seen);
    return seen;
  };

  const prompt = await createNeoPlanContext(
    async () => ({ asks: [], todos: [], questions: [] }),
    12_000,
    neoTurnContext(app.db)
  )('prompt');
  evidence.promptContext = prompt;
  assert.doesNotMatch(prompt, /Steps waiting on your next move/, 'the prompt omits the list');
  let seen = await sweep('two sweeps at the start, after a prompt', 0);
  assert.equal(seen.lists.length, 1, 'the prompt leaves the wake to the round');
  assert.match(seen.lists[0]!, /^You are a clone of Neo/, 'ten at once go to the helper');
  assert.equal(messages().length, 0, 'Neo is not woken for them');
  assert.equal(seen.lists[0]!.match(/^- Todo /gm)?.length, 10, 'the list names all ten steps');
  assert.equal((await sweep('two sweeps ten minutes later', 10)).lists.length, 1);

  add('failed-step', at + 11 * MINUTE);
  todos.updateTodo(
    todos.getTodo('failed-step')!,
    { state: 'blocked', blockedBy: 'failure' },
    at + 12 * MINUTE
  );
  seen = await sweep('a failed step wakes Neo on the next beat', 14);
  assert.equal(seen.lists.length, 2, 'a step joining the list wakes Neo at once');
  assert.match(seen.lists[1]!, /\(failed-step\): it failed \(told 0 times/);
  assert.match(seen.lists[1]!, /^# Neo attention round/, 'one new step goes to Neo');
  assert.equal((await sweep('two sweeps at 30 minutes', 30)).lists.length, 3);
  todos.updateTodo(todos.getTodo('failed-step')!, { state: 'removed', reason: 'Synthetic' }, clock);

  todos.updateTodo(todos.getTodo('step-9')!, { state: 'removed', reason: 'Synthetic' }, clock);
  seen = await sweep('a removed step leaves the next list', 60);
  assert.equal(seen.lists.length, 4);
  assert(!seen.lists[3]!.includes('(step-9)'));
  assert.equal(seen.lists[3]!.match(/^- Todo /gm)?.length, 9);

  add('late-step', at + DAY - 10 * MINUTE);
  assert.equal((await sweep('just before one day', DAY / MINUTE - 1)).cards.length, 0);
  seen = await sweep('at one day', DAY / MINUTE);
  assert.equal(seen.cards.length, 9, 'each step still on the list after one day opens a card');
  assert.match(
    seen.cards.find((card) => card.step === 'step-0')?.text ?? '',
    /^"step-0" has not moved for a day; it has no instruction yet; let Neo take it up now$/
  );
  assert(seen.cards.every((card) => card.covered.length === 0), 'the cards cover no step');
  seen = await sweep('30 minutes after one day', DAY / MINUTE + 30);
  const last = seen.lists.at(-1)!;
  assert.equal(last.match(/^- Todo /gm)?.length, 10, 'carded steps stay with Neo');

  for (const card of todos.listQuestions('ask'))
    todos.answerQuestion(card, ['Let Neo handle it now'], 'button', clock);
  seen = await sweep('two days, after every card was answered', (2 * DAY) / MINUTE);
  assert.equal(seen.cards.length, 10, 'only late-step gets its first card; no second card');
  assert.equal(seen.cards.filter((card) => card.step === 'step-0').length, 1);

  const worker = { adapter: 'hyperneo', id: 'synthetic-idle-worker' };
  db.prepare(
    'INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(
    worker.id,
    'Synthetic idle worker',
    'general',
    join(run, 'workspace'),
    new Date(at).toISOString(),
    new Date(at).toISOString(),
    'active',
    '{}',
    '{}'
  );
  for (const card of todos.listQuestions('ask').filter(({ state }) => state === 'open'))
    todos.answerQuestion(card, ['Let Neo handle it now'], 'button', clock);
  add('idle-step', clock);
  todos.updateTodo(todos.getTodo('idle-step')!, { instruction: 'Do it.' }, clock);
  todoSessions.create('idle-step', { verb: 'send', ref: worker });
  todoSessions.recordRef('idle-step', worker, clock);
  todos.updateTodo(todos.getTodo('idle-step')!, { state: 'doing', startedAt: clock }, clock);
  todoSessions.recordNudge('idle-step', { since: clock, nudges: 0, live: 'done' });
  const idleMinute = (clock - at) / MINUTE;
  await sweep('the idle step joins the list', idleMinute + 1);
  await sweep('the idle step is woken again', idleMinute + 31);
  const idleCard = () =>
    cards().find((card) => card.step === 'idle-step')?.state;
  await sweep('a started step with an idle worker at one day', (3 * DAY) / MINUTE + 1);
  assert.equal(idleCard(), 'open', 'the idle running step gets its card');
  clock = at + 3 * DAY + 2 * MINUTE;
  await service.todoRunner.refresh((message, error) => {
    throw new Error(message, { cause: error });
  });
  assert.notEqual(todos.getTodo('idle-step')?.blockedBy, 'question', 'the runner does not park it');
  await sweep('after the runner ran', (3 * DAY) / MINUTE + 3);
  assert.equal(idleCard(), 'open', 'the card stays open for the human');

  const finishedAt = clock;
  for (const id of ['finished-ask', 'follow-up-ask']) {
    todos.openMatter({
      id,
      sessionId: root,
      projectId: null,
      originMessageId: null,
      title: id,
      request: 'Synthetic work',
      createdAt: finishedAt,
    });
    const todo = todos.addTodo(
      `${id}-step`,
      id,
      {
        title: `${id}-step`,
        doneWhen: 'Observed',
        check: null,
        named: null,
        instruction: null,
        producesFollowUp: id === 'follow-up-ask',
      },
      finishedAt
    );
    todos.updateTodo(todo, { state: 'done', finishedAt }, finishedAt);
  }
  const finishedMinute = (finishedAt - at) / MINUTE;
  const askCards = () => todos.listQuestions('finished-ask');
  const followUpCards = () => todos.listQuestions('follow-up-ask');
  seen = await sweep('finished asks at three hours', finishedMinute + 180);
  assert.match(seen.lists.at(-1)!, /Ask "finished-ask".*neo.matter.settle.*told 0 times/);
  assert.match(seen.lists.at(-1)!, /Todo "follow-up-ask-step".*neo.todo.add.*told 0 times/);
  assert(
    messages().filter((text) => !text.startsWith('# Neo attention round'))
      .every((text) => !text.includes('finished-ask') && !text.includes('follow-up-ask')),
    'neither entry sends a standalone reminder'
  );
  const repeated = await sweep('finished asks 30 minutes later', finishedMinute + 210);
  assert.equal(repeated.lists.length, seen.lists.length + 1);
  assert.match(repeated.lists.at(-1)!, /Ask "finished-ask"/);
  assert.match(repeated.lists.at(-1)!, /Todo "follow-up-ask-step"/);

  await sweep('finished asks just before one day', finishedMinute + DAY / MINUTE - 1);
  assert.equal(askCards().length, 0);
  assert.equal(followUpCards().length, 0);
  await sweep('finished asks at one day', finishedMinute + DAY / MINUTE);
  assert.equal(askCards().length, 1);
  assert.equal(followUpCards().length, 1);
  assert.match(askCards()[0]!.text, /Every step of "finished-ask" is finished/);
  assert.match(followUpCards()[0]!.text, /"follow-up-ask-step" is finished, but its next step has been missing/);
  for (const [askId, card] of [
    ['finished-ask', askCards()[0]!],
    ['follow-up-ask', followUpCards()[0]!],
  ] as const) {
    const receipt = await invokeOperation(
      app.sessionManager.getOperationRegistry(),
      'neo.matter.read',
      { matterId: askId },
      { source: 'rpc', principal: 'local' }
    );
    assert.equal(receipt.kind, 'completed');
    const result = receipt.value as { entry: { questions: { id: string; state: string }[] } };
    assert.equal(result.entry.questions.find(({ id }) => id === card.id)?.state, 'open');
  }
  todos.answerQuestion(askCards()[0]!, ['Let Neo handle it now'], 'button', clock);
  seen = await sweep('finished asks after two days', finishedMinute + (2 * DAY) / MINUTE);
  assert.equal(askCards().length, 1);
  assert.equal(followUpCards().length, 1);
  assert.match(seen.lists.at(-1)!, /Ask "finished-ask"/);
  assert.match(seen.lists.at(-1)!, /Todo "follow-up-ask-step"/);

  todos.settleMatter(todos.getMatter('finished-ask')!, 'done', 'Observed', clock);
  todos.addTodo(
    'follow-up',
    'follow-up-ask',
    {
      title: 'Follow up',
      doneWhen: 'Observed',
      check: null,
      named: null,
      instruction: null,
      dependsOn: ['follow-up-ask-step'],
    },
    clock
  );
  seen = await sweep(
    'settlement and follow-up clear the entries',
    finishedMinute + (2 * DAY) / MINUTE + 30
  );
  assert.doesNotMatch(seen.lists.at(-1)!, /Ask "finished-ask"|Todo "follow-up-ask-step"/);
  assert.equal(followUpCards()[0]?.state, 'retired');

  const nextFinishMinute = (clock - at) / MINUTE + 30;
  clock = at + nextFinishMinute * MINUTE;
  todos.updateTodo(todos.getTodo('follow-up')!, { state: 'done', finishedAt: clock }, clock);
  seen = await sweep('the finished follow-up puts the ask back on the list', nextFinishMinute);
  assert.match(seen.lists.at(-1)!, /Ask "follow-up-ask".*told 0 times/);
  await sweep('just before a day after the new finish', nextFinishMinute + DAY / MINUTE - 1);
  assert.deepEqual(followUpCards().map(({ state }) => state), ['retired']);
  await sweep('the new finish opens one new card', nextFinishMinute + DAY / MINUTE);
  const newCard = followUpCards().find(({ state }) => state === 'open');
  assert.match(newCard?.text ?? '', /Every step of "follow-up-ask" is finished/);
  assert.equal(followUpCards().length, 2);
  await sweep('the new finish does not get a duplicate card', nextFinishMinute + DAY / MINUTE + 30);
  assert.equal(followUpCards().length, 2);

  const removedAskId = 'ask-with-removed-step';
  todos.openMatter({
    id: removedAskId,
    sessionId: root,
    projectId: null,
    originMessageId: null,
    title: removedAskId,
    request: 'Synthetic work',
    createdAt: at,
  });
  const draft = {
    title: 'Step',
    doneWhen: 'Observed',
    check: null,
    named: null,
    instruction: null,
  };
  const completed = todos.addTodo('old-done-step', removedAskId, draft, at);
  todos.updateTodo(completed, { state: 'done', finishedAt: at }, at);
  const remaining = todos.addTodo('last-live-step', removedAskId, draft, at);
  const removalMinute = (clock - at) / MINUTE + 30;
  clock = at + removalMinute * MINUTE;
  todos.updateTodo(remaining, { state: 'removed', reason: 'No longer needed' }, clock);
  seen = await sweep('a recent removal makes an old ask ready to settle', removalMinute);
  assert.match(seen.lists.at(-1)!, /Ask "ask-with-removed-step".*told 0 times/);
  assert.equal(todos.listQuestions(removedAskId).length, 0);
  await sweep('the ready ask is woken again', removalMinute + 30);
  assert.equal(todos.listQuestions(removedAskId).length, 0);
  await sweep('one day after removing the last live step', removalMinute + DAY / MINUTE);
  assert.equal(todos.listQuestions(removedAskId).length, 1);
  evidence.passed = true;
  console.log('PASS');
} catch (error) {
  evidence.error = String(error);
  throw error;
} finally {
  await service?.dispose();
  await app?.cleanup();
  Date.now = realNow;
  writeFileSync(join(run, 'evidence/neo-turn-beat.json'), JSON.stringify(evidence, null, 2));
}
