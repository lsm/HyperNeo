process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { InternalEventBus, type DaemonInternalEventMap } from '../../../packages/daemon/src/lib/internal-event-bus.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { createMailboxEntry } from '../../../packages/daemon/src/lib/mailbox/entry.ts';
import { enqueueMailboxEntry } from '../../../packages/daemon/src/lib/mailbox/enqueue.ts';
import { NeoWakeQueueRepository } from '../../../packages/daemon/src/storage/repositories/neo-wake-queue-repository.ts';
import { sdkDeliveryTeardown } from '../../../packages/daemon/src/storage/repositories/sdk-message-transactions.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { neoReadTools } from '../../../packages/daemon/src/lib/neo/session-config.ts';
import { neoCloneParent } from '../../../packages/daemon/src/lib/neo/session-policy.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const dir of ['workspace', 'bin', 'evidence']) mkdirSync(join(run, dir), { recursive: true });
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));
process.env.PATH = join(run, 'bin') + ':' + process.env.PATH;
globalThis.fetch = (() => {
  throw new Error('External HTTP is disabled');
}) as typeof fetch;
const HOUR = 3_600_000;
const at = Date.now();
const realNow = Date.now;
let clock = at;
Date.now = () => clock;
const evidence: Record<string, unknown> = { checks: [] };
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let service: ReturnType<typeof createNeoService> | undefined;
let transport: WebSocketClientTransport | undefined;
const hub = new MessageHub({ defaultSessionId: 'global' });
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
  assert(app.server.port > 0 && app.server.port !== 8399);
  evidence.port = app.server.port;
  const events = new InternalEventBus<DaemonInternalEventMap>();
  const gateway = app.db.gateway;
  const runDbOp = gateway.run;
  let legacyReadFailures = 0;
  let failLegacyRead = false;
  let beforeRoundCommit: ((sessionId: string) => void) | undefined;
  gateway.run = new Proxy(runDbOp, {
    apply(runOp, receiver, args) {
      if (failLegacyRead && args[0].name === 'neo.attention.legacySessions') {
        legacyReadFailures++;
        return Promise.reject(new Error('Synthetic legacy session read failure'));
      }
      if (args[0].name === 'neo.attention.commitRound') beforeRoundCommit?.(args[1].sessionId);
      return Reflect.apply(runOp, receiver, args);
    },
  });
  try {
    service = createNeoService(app.db, app.sessionManager, app.messageHub, events);
  } finally {
    gateway.run = runDbOp;
  }
  const db = app.db.getDatabase();
  const root = 'neo:00000000-0000-4000-8000-00000000a771';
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
    JSON.stringify({ queryMode: 'manual', allowedTools: neoReadTools().allowedTools, toolSelection: { version: 1, choices: {} } }),
    '{}'
  );
  db.prepare("INSERT INTO neo_session_bindings (session_id, kind) VALUES (?, 'neo')").run(root);
  const { todos, todoSessions } = service;
  let stepReads = 0;
  todoSessions.read = new Proxy(todoSessions.read, {
    apply(read, repo, args) {
      if (args[0] === 'neoStepFacts') stepReads++;
      return Reflect.apply(read, repo, args);
    },
  });

  const openMatter = (id: string) =>
    todos.openMatter({
      id,
      sessionId: root,
      projectId: null,
      originMessageId: null,
      title: 'Synthetic ask',
      request: 'Synthetic work',
      createdAt: at,
    });
  openMatter('ask');
  const add = (id: string, change: Record<string, unknown> = {}, when = at, matterId = 'ask') =>
    todos.addTodo(
      id,
      matterId,
      {
        title: id,
        doneWhen: 'Observed',
        check: null,
        named: null,
        instruction: 'Do the synthetic step.',
        approvedAt: at,
        dependsOn: [],
        ...change,
      },
      when
    );
  const worker = { adapter: 'hyperneo', id: 'synthetic-worker' };
  const fail = (id: string) => {
    todoSessions.create(id, { verb: 'send', ref: worker });
    todoSessions.recordRef(id, worker, at);
    todos.updateTodo(todos.getTodo(id)!, { state: 'doing', startedAt: at }, at);
    todoSessions.recordNudge(id, { since: at, nudges: 0, live: 'done' });
    return todos.updateTodo(
      todos.getTodo(id)!,
      { state: 'blocked', blockedBy: 'failure', blockedReason: 'Synthetic build exited 7.' },
      at
    );
  };
  add('plan-step', { producesFollowUp: true, instruction: null });
  todos.updateTodo(todos.getTodo('plan-step')!, { state: 'done', finishedAt: at }, at);
  add('covered-step', { dependsOn: ['plan-step'] });
  todos.askQuestion(
    'card',
    'ask',
    {
      text: 'Retry the covered step?',
      kind: 'choice',
      options: ['Retry', 'Remove'],
      multiple: false,
      noLabel: null,
      yesLabel: null,
      todos: [fail('covered-step').id],
    },
    at
  );
  add('queued-step');
  todoSessions.create('queued-step', { verb: 'start', adapter: 'hyperneo' } as never);
  add('waiting-step', { instruction: null, dependsOn: ['queued-step'] });
  add('failed-step');
  fail('failed-step');
  const mailbox = () =>
    (
      db
        .prepare(
          `SELECT json_extract(payload, '$.message.message.content') AS text
             FROM job_queue WHERE queue = 'mailbox'
              AND json_extract(payload, '$.to.sessionId') = ? ORDER BY created_at, rowid`
        )
        .all(root) as { text: string }[]
    ).map((row) => String(row.text));
  const isList = (text: string) => text.startsWith('# Neo attention round');
  const clones = () =>
    db.prepare("SELECT id, parent_id AS parent FROM sessions WHERE id LIKE 'neo:clone:%' ORDER BY created_at, rowid")
      .all() as { id: string; parent: string }[];
  const briefOf = (id: string) =>
    (db.prepare(`SELECT json_extract(payload, '$.message.message.content') AS text FROM job_queue
      WHERE queue = 'mailbox' AND json_extract(payload, '$.to.sessionId') = ?`).all(id) as { text: string }[])
      .map(({ text }) => String(text));
  const waitUntil = async (ready: () => boolean, scenario: string) => {
    const until = performance.now() + 10_000;
    while (!ready()) {
      assert(performance.now() < until, scenario);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  const ranAs = new Map<string, string | null>();
  const finishClones = async () => {
    for (const { id } of clones()) {
      if (!ranAs.has(id)) ranAs.set(id, neoCloneParent(app!.db, id));
      db.prepare(`UPDATE job_queue SET status = 'completed' WHERE queue = 'mailbox'
        AND json_extract(payload, '$.to.sessionId') = ?`).run(id);
      await events.publish('session.updated', { sessionId: id, processingState: { status: 'processing' } });
      await app.db.saveSDKMessage(id, {
        type: 'result', subtype: 'success', is_error: false, uuid: crypto.randomUUID(), session_id: id,
        duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: 'done', total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 1 },
      } as never);
      await events.publish('session.updated', { sessionId: id, processingState: { status: 'idle' } });
    }
    await waitUntil(() => !service!['attentionClone'].state().running, 'the finished clone did not release its items');
    service!.matterHolds.endNeoTurn();
  };
  const handedToClone = async (todo: string) => {
    await finishClones();
    const clone = clones().at(-1)!;
    assert.equal(clone?.parent, root, 'the clone is a child of Neo');
    const brief = briefOf(clone.id);
    assert.equal(brief.length, 1, 'the clone gets one brief');
    assert.match(brief[0]!, /You are a clone of Neo/);
    assert(brief[0]!.includes(`(${todo})`), 'the brief carries the stuck item');
    assert.match(brief[0]!, /told 1 time before this round/);
    assert.equal(ranAs.get(clone.id), root, 'the clone runs as Neo');
    const tools = neoReadTools(true).allowedTools;
    assert(!tools.some((tool: string) => tool.endsWith('__neo_publish')), 'no chat publish tool');
    assert(tools.some((tool: string) => tool.endsWith('__neo_question')), 'cards stay available');
    (evidence.checks as unknown[]).push({ name: `clone for ${todo}`, clone, brief: brief[0] });
    await waitUntil(() => app!.db.getSession(clone.id)?.status === 'archived', 'a finished clone is archived');
    return clone.id;
  };
  const sweep = async (name: string, hours: number) => {
    const before = mailbox().length;
    clock = at + hours * HOUR;
    const previousReads = stepReads;
    await service!.sweepPacks();
    await service!.sweepPacks();
    assert.equal(stepReads - previousReads, 2, 'each sweep shares one step snapshot with the round');
    await finishClones();
    const fresh = mailbox().slice(before);
    const told = { lists: fresh.filter(isList), wakes: fresh.filter((text) => !isList(text)) };
    (evidence.checks as unknown[]).push({ name, hours, ...told });
    return told;
  };
  const entry = (id: string) => `- Todo "${id}" (${id}): `;
  const first = await sweep('two sweeps at the start', 0);
  assert.equal(first.lists.length, 1, 'one list for the pass, not one wake per step');
  assert.equal(first.wakes.length, 0, 'no per-step wake');
  assert(first.lists[0]!.includes(`${entry('failed-step')}it failed (`));
  for (const id of ['covered-step', 'plan-step'])
    assert(!first.lists[0]!.includes(`(${id})`), `${id} is not Neo's`);
  const second = await sweep('two sweeps an hour later', 1);
  assert.equal(second.lists.length, 1, 'the unchanged list returns after 30 minutes');
  assert.equal(second.wakes.length, 0);
  assert(second.lists[0]!.includes('A clone is handling this: Todo "failed-step"'), 'Neo sees the handoff on its second reminder');
  assert.equal(clones().length, 1, 'one clone for the second reminder');
  await handedToClone('failed-step');
  todos.updateTodo(todos.getTodo('failed-step')!, { state: 'done', finishedAt: clock }, clock);
  const third = await sweep('after Neo finished the failed todo', 4);
  assert(!third.lists.some((text) => text.includes('(failed-step)')), 'a done step leaves the list');
  for (const id of ['covered-step', 'queued-step', 'waiting-step', 'failed-step'])
    todos.updateTodo(todos.getTodo(id)!, { state: 'removed', reason: 'Synthetic' }, clock);
  const fourth = await sweep('the plan step is last and nothing follows it', 5);
  assert.equal(fourth.wakes.length, 0, 'the missing follow-up has no standalone wake');
  assert(fourth.lists[0]!.includes(`${entry('plan-step')}it has no follow-up todo`));
  const stopped = 'synthetic-stopped-worker';
  db.prepare(
    'INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(
    stopped, 'Synthetic stopped worker', 'general', join(run, 'workspace'),
    new Date(at).toISOString(), new Date(at).toISOString(), 'ended', '{}', '{}'
  );
  for (const blocker of ['environment', 'check', 'held'] as const) {
    const id = `stopped-${blocker}`;
    add(id);
    todoSessions.create(id, { verb: 'send', ref: { adapter: 'hyperneo', id: stopped } });
    todoSessions.recordRef(id, { adapter: 'hyperneo', id: stopped }, at);
    todoSessions.recordNudge(id, { since: at, nudges: 0, live: 'running', liveSince: at });
    todos.updateTodo(todos.getTodo(id)!, { state: 'doing', startedAt: at }, at);
    todos.updateTodo(todos.getTodo(id)!, { state: 'blocked', blockedBy: blocker }, clock);
  }
  await service.todoRunner.refresh((message, error) => { throw new Error(message, { cause: error }); });
  const stoppedTold = await sweep('after status refresh finds the blocked workers stopped', 6);
  assert.equal(stoppedTold.lists.length, 1);
  assert(stoppedTold.lists[0]!.includes(`${entry('stopped-environment')}its worker hit an environment blocker (`));
  assert(stoppedTold.lists[0]!.includes(`${entry('stopped-check')}its pack judged the check blocked (`));
  assert(!stoppedTold.lists[0]!.includes('(stopped-held)'), 'a held todo is not on the list');
  add('active-plan', { plan: true }, clock);
  add('design-only', { plan: true, deliveryScope: 'design' }, clock);
  const planLine = async (name: string, hours: number, reason: string) => {
    const told = await sweep(name, hours);
    assert.equal(told.lists.length, 1);
    assert.equal(told.wakes.length, 0);
    const list = told.lists[0]!.replaceAll('- A clone is handling this: ', '- ');
    const line = list.split('\n').find((line) => line.startsWith(entry('active-plan')));
    assert.equal(line?.split(/ \((?:told|since) /)[0], `${entry('active-plan')}${reason}`);
    assert(list.includes(`${entry('design-only')}it is ready and the daemon cannot start it (`));
  };
  await planLine('plan has no steps', 7, 'the plan is missing implementation steps');
  add('build-step', { dependsOn: ['active-plan'] }, clock);
  await planLine('steps have no check', 8, 'the current plan steps need a check');
  db.prepare('UPDATE neo_todos SET plan_check_json = ? WHERE id = ?').run(
    JSON.stringify({
      session: 'synthetic-checker',
      model: 'synthetic-model',
      stepIds: ['build-step'],
      anotherModelUsable: false,
    }),
    'active-plan'
  );
  await planLine('checked steps have no sign-off', 9, 'the current plan steps need human sign-off');
  todos.askQuestion(
    'signoff',
    'ask',
    {
      text: 'Sign off on the current plan steps?',
      kind: 'choice',
      options: ['Sign off'],
      multiple: false,
      noLabel: null,
      yesLabel: null,
      cause: 'plan-signoff',
      todoId: 'active-plan',
      todos: ['build-step'],
    },
    clock
  );
  const openSignoff = await sweep('an open sign-off card owns the plan', 10);
  assert.equal(openSignoff.lists.length, 1);
  assert(!openSignoff.lists[0]!.includes('(active-plan)'));
  clock += 60_000;
  add('settled-step', { instruction: null }, clock);
  db.prepare('UPDATE sessions SET processing_state = ? WHERE id = ?').run(
    JSON.stringify({ status: 'processing', messageId: 'synthetic-turn', phase: 'thinking' }), root
  );
  const beforeSettle = mailbox().length;
  await service.sweepPacks();
  assert.equal(mailbox().length, beforeSettle, 'a fresh step waits while Neo is busy');
  await events.publish('session.updated', { sessionId: stopped, processingState: { status: 'idle' } });
  assert.equal(mailbox().length, beforeSettle, 'a worker settling does not wake Neo');
  const previousReads = stepReads;
  await events.publish('session.updated', { sessionId: root, processingState: { status: 'idle' } });
  await events.publish('session.updated', { sessionId: root, processingState: { status: 'idle' } });
  assert.equal(stepReads - previousReads, 2, 'a settled round reads current step facts');
  const afterSettle = mailbox().slice(beforeSettle);
  assert.equal(afterSettle.length, 1, 'a settled Neo gets one round even if already busy again');
  assert(afterSettle[0]?.includes(`${entry('settled-step')}it has no instruction`));
  assert(!afterSettle[0]?.includes('(design-only)'), 'a recently told step does not repeat');
  const { uuid } = db.prepare(`
    SELECT json_extract(payload, '$.messageUuid') AS uuid FROM job_queue
    WHERE queue = 'mailbox' AND json_extract(payload, '$.message.message.content') = ?
  `).get(afterSettle[0]) as { uuid: string };
  db.prepare(`
    UPDATE job_queue SET status = 'completed' WHERE queue = 'mailbox'
      AND json_extract(payload, '$.messageUuid') != ?
  `).run(uuid);
  transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    createSocket: (url) => createLocalSocket(url),
  });
  hub.registerTransport(transport);
  await transport.connect();
  app.jobProcessor.start();
  const deadline = performance.now() + 10_000;
  while (app.db.getSDKMessageRepo().getUserSendStatus(root, uuid) !== 'deferred') {
    assert(performance.now() < deadline, 'the settled round did not reach the deferred message list');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await app.jobProcessor.stop();
  const deferred = await hub.request<{ total: number; messages: { uuid: string; text: string }[] }>(
    'session.messages.byStatus', { sessionId: root, status: 'deferred' }
  );
  assert.equal(deferred.total, 1);
  assert.equal(deferred.messages[0]?.uuid, uuid);
  assert.equal(deferred.messages[0]?.text, afterSettle[0]);
  (evidence.checks as unknown[]).push({ name: 'settled Neo resumes before delivery', deferred });

  clock += 60_000;
  db.prepare('UPDATE sessions SET processing_state = ? WHERE id = ?').run(
    JSON.stringify({ status: 'idle' }), root
  );
  const crowded = Array.from({ length: 24 }, (_, index) => `crowded-${index}`);
  for (const id of crowded)
    todos.addTodo(id, 'ask', {
      title: `${id} ${'界'.repeat(145)}`, doneWhen: 'Observed', check: null, named: null,
      instruction: null, approvedAt: clock, dependsOn: [],
    }, clock);
  await service.attend({
    kind: 'todo.wait_ended',
    subject: { type: 'todo', id: 'synthetic-progress' },
    since: clock,
    facts: { text: 'The separate build wait ended.' },
  });
  const beforeCrowded = mailbox().length;
  await service.sweepPacks();
  const firstPage = mailbox()[beforeCrowded]!;
  assert(Buffer.byteLength(firstPage) <= 4096, 'round keeps the 4 KiB budget');
  const firstIds = crowded.filter((id) => firstPage.includes(`(${id}):`));
  assert.equal(firstPage.split('\n').at(-1), `${crowded.length - firstIds.length} more not shown.`);
  assert.deepEqual(firstPage.match(/^## P.*/gm), ['## P2 · Progress', '## P3 · Stuck']);
  assert(firstPage.includes('The separate build wait ended.'));
  assert.doesNotMatch(firstPage, /\[truncated\]/);
  const heldTurnLists = db.prepare(`
    SELECT COUNT(*) AS count FROM job_queue
    WHERE queue = 'neo_notes' AND json_extract(payload, '$.neoAttention.kind') = 'neo.turn_list'
  `).get() as { count: number };
  assert.equal(heldTurnLists.count, 0, 'scanned steps never become a held turn-list summary');
  const afterPage = db.prepare(
    "SELECT id FROM neo_turn_told WHERE kind = 'neo.turn_list' AND subject_type = 'step' AND id LIKE 'crowded-%' ORDER BY id"
  ).all() as { id: string }[];
  assert.deepEqual(afterPage.map(({ id }) => id), firstIds.toSorted(), 'only visible steps count as told');
  await service.sweepPacks();
  const secondPage = mailbox()[beforeCrowded + 1]!;
  assert(secondPage && Buffer.byteLength(secondPage) <= 4096);
  assert(firstIds.every((id) => !secondPage.includes(`(${id}):`)), 'overflow stays due');

  for (const id of crowded)
    todos.updateTodo(todos.getTodo(id)!, { state: 'removed', reason: 'Synthetic' }, clock);
  const beforePrune = mailbox().length;
  db.prepare('INSERT INTO neo_turn_told VALUES (?, ?, ?, ?, ?, ?)').run(
    'neo.turn_list', 'step', 'retired-step', at - 72 * HOUR, 2, at - 72 * HOUR
  );
  db.prepare('INSERT INTO neo_turn_told VALUES (?, ?, ?, ?, ?, ?)').run(
    'todo.stalled', 'todo', 'retired-step', at - 72 * HOUR, 2, at - 72 * HOUR
  );
  db.prepare('INSERT INTO neo_turn_told VALUES (?, ?, ?, ?, ?, ?)').run(
    'neo.turn_list', 'step', 'stopped-held', at - 72 * HOUR, 2, at - 72 * HOUR
  );
  await service.sweepPacks();
  assert.equal(mailbox().length, beforePrune, 'pruning works without queuing a wake');
  const retained = db.prepare(`SELECT kind, id FROM neo_turn_told
    WHERE id IN ('retired-step', 'stopped-held') ORDER BY id`).all();
  assert.deepEqual(retained, [
    { kind: 'todo.stalled', id: 'retired-step' },
    { kind: 'neo.turn_list', id: 'stopped-held' },
  ], 'pruning only removes inactive step history');
  (evidence.checks as unknown[]).push({
    name: 'bounded mixed round and inactive history', firstIds, retained, firstBytes: Buffer.byteLength(firstPage), heldTurnLists: heldTurnLists.count,
  });

  const corrected = 'corrected-step';
  openMatter('corrected-matter');
  add(corrected, { instruction: null }, clock - HOUR, 'corrected-matter');
  db.prepare('INSERT INTO neo_turn_told VALUES (?, ?, ?, ?, ?, ?)').run(
    'neo.turn_list', 'step', corrected, clock, 1, clock
  );
  const beforeCorrection = mailbox().length;
  await service.sweepPacks();
  await service.sweepPacks();
  const correctedRounds = mailbox().slice(beforeCorrection).filter((text) => text.includes(`(${corrected}):`));
  assert.equal(correctedRounds.length, 1, 'an earlier scanned episode is reported once before its repeat interval');
  assert.match(correctedRounds[0]!, /told 0 times before this round/);
  service.matterHolds.endNeoTurn();
  clock += HOUR;
  const beforeRepeat = mailbox().length;
  await service.sweepPacks();
  const repeated = mailbox().slice(beforeRepeat).flatMap((text) => text.split('\n'))
    .find((line) => line.includes(`(${corrected}):`));
  assert.match(repeated ?? '', /A clone is handling this/, 'the earlier episode reaches its second reminder');
  await handedToClone(corrected);
  (evidence.checks as unknown[]).push({ name: 'earlier scanned episode', correctedRounds, repeated });

  const stalled = 'stalled-scan';
  const coveredStall = 'covered-stall';
  const stallSince = clock;
  const setStalled = (id: string) =>
    todos.updateTodo(todos.getTodo(id)!, { state: 'blocked', blockedBy: 'stalled' }, clock);
  for (const id of [stalled, coveredStall]) {
    add(id, {}, clock);
    setStalled(id);
  }
  todos.askQuestion(
    'stall-card', 'ask',
    { text: 'What should happen to the covered stall?', kind: 'reply', options: null,
      multiple: false, noLabel: null, yesLabel: null, todoId: coveredStall, todos: [coveredStall] },
    clock
  );
  const stallLines = async (at: number) => {
    clock = at;
    const before = mailbox().length;
    await service!.sweepPacks();
    await service!.sweepPacks();
    await finishClones();
    const fresh = mailbox().slice(before);
    assert(fresh.every((text) => !text.includes(coveredStall)), 'an open card covers the stall');
    return fresh.flatMap((text) => text.split('\n')).filter((line) => line.includes(`(${stalled})`));
  };
  const firstStall = await stallLines(stallSince);
  assert.equal(firstStall.length, 1, 'one line owns the stalled todo');
  assert.match(firstStall[0]!, /is still stalled.*told 0 times before this round/);
  assert.deepEqual(await stallLines(stallSince + 4 * HOUR - 1), []);
  const beforeRefresh = mailbox().length;
  await service.refreshDriverWork();
  assert(mailbox().slice(beforeRefresh).every((text) => !text.includes('of 3; the todo stays visible')));
  const lastStall = await stallLines(stallSince + 4 * HOUR);
  assert.equal(lastStall.length, 1);
  assert.match(lastStall[0]!, /A clone is handling this: Todo "stalled-scan" \(stalled-scan\) is still stalled/);
  await handedToClone(stalled);
  assert.deepEqual(await stallLines(stallSince + 8 * HOUR), []);
  clock += HOUR;
  todoSessions.create(stalled, { verb: 'send', ref: worker });
  todoSessions.recordRef(stalled, worker, clock);
  todoSessions.recordNudge(stalled, { since: clock, nudges: 0, live: 'running', liveSince: clock });
  todos.updateTodo(todos.getTodo(stalled)!, { state: 'doing', startedAt: clock }, clock);
  assert.deepEqual(await stallLines(clock), []);
  clock += HOUR;
  setStalled(stalled);
  const newStall = await stallLines(clock);
  assert.equal(newStall.length, 1);
  assert.match(newStall[0]!, /told 0 times before this round/);
  const restartedAt = clock;
  await stallLines(restartedAt + 4 * HOUR);
  await handedToClone(stalled);
  const stallCards = () => todos.listQuestions('ask')
    .filter((card) => card.cause === `neo_turn_overdue:${stalled}`);
  for (const todo of todos.listTodos('ask').filter(({ id }) => id !== stalled))
    todos.updateTodo(todo, { state: 'removed', reason: 'Synthetic' }, clock);
  todos.askQuestion(
    'matter-card', 'ask',
    { text: 'Which region?', kind: 'reply', options: null, multiple: false, noLabel: null, yesLabel: null, todos: [] },
    clock
  );
  const chatRaises = async () => {
    const page = await hub.request<{ ok: boolean; items: { shortText: string; card?: { questionId: string } }[] }>(
      'operation.invoke',
      { name: 'neo.publication.read', input: { conversationId: root.slice('neo:'.length), limit: 100 } }
    );
    assert.equal(page.ok, true);
    return page.items.filter(({ card }) => card?.questionId === 'matter-card').map(({ shortText }) => shortText);
  };
  await stallLines(restartedAt + 24 * HOUR - 1);
  assert.deepEqual(await chatRaises(), [], 'an unchanged stall gets a day before its open card is raised');
  assert.deepEqual(stallCards(), [], 'an unchanged stall gets a day before escalation');
  await stallLines(restartedAt + 24 * HOUR + 1);
  const raised = await chatRaises();
  assert.equal(raised.length, 1, 'two tells and a day raise the open card in the human chat once');
  assert(raised[0]!.startsWith(`Neo has not moved "${stalled}" for a day: `));
  assert.equal(todos.getQuestion('matter-card')?.state, 'open', 'the raised card still waits for the human');
  assert.deepEqual(stallCards(), [], 'an open card on the matter is reused, not joined by another');
  for (const card of todos.listQuestions('ask').filter(({ state }) => state === 'open'))
    todos.answerQuestion(card, 'Synthetic answer', 'chat', clock);
  await stallLines(restartedAt + 24 * HOUR + 2);
  const escalated = stallCards();
  assert.equal(escalated.length, 1, 'with no open card left, the stall opens a single human card');
  assert.deepEqual(await chatRaises(), raised, 'the answered card is not raised again');
  assert(escalated[0]!.text.includes(new Date(restartedAt + 4 * HOUR).toISOString()));
  (evidence.checks as unknown[]).push({ name: 'stalled todo round and four-hour ladder', firstStall, lastStall, newStall, raised, card: escalated[0]!.text });

  clock = realNow();
  const legacyId = 'legacy-progress';
  const legacySubject = 'ask.idle:synthetic-upgrade';
  const legacyText = 'An upgrade must preserve this queued progress note.';
  const legacyEntry = createMailboxEntry({
    to: { kind: 'session', sessionId: root },
    origin: 'session:synthetic-worker',
    messageUuid: legacyId,
    message: { type: 'user', parent_tool_use_id: null, message: { content: legacyText } },
  });
  const legacy = new NeoWakeQueueRepository(db);
  assert.equal(legacy.holdOnce(legacyEntry, legacySubject), true);
  const legacyKey = `neo-note:${legacySubject}:${legacyId}:${root}`;
  const jobs = app.db.getJobQueueRepo();
  assert.equal(jobs.submissionReceipt(legacyKey, 'v1'), true);
  const notes = () => jobs.listActiveByPayload('neo_notes', { 'to.sessionId': root }, ['pending']);
  const original = notes().find(({ payload }) => payload.messageUuid === legacyId);
  assert(original);
  const human = '  Keep every human word.\n  ';
  const humanId = crypto.randomUUID();
  assert.equal((await hub.request<{ ok: boolean }>('operation.invoke', {
    name: 'neo.message.send', input: { sessionId: root, requestId: humanId, content: human },
  })).ok, true);
  const humanContent = app.db.getSDKMessageRepo().getDeliveryContent(root, humanId)?.content;
  assert(Array.isArray(humanContent));
  assert(humanContent.some((block) => block.type === 'text' && block.text === human));
  assert(!JSON.stringify(humanContent).includes(legacyText));
  assert.equal(jobs.submissionReceipt(legacyKey, 'v1'), true, 'human intake leaves the note pending');
  db.prepare("UPDATE job_queue SET status = 'completed' WHERE queue = 'mailbox' AND status = 'pending'").run();
  for (const [messageUuid, text, wake] of [
    ['new-progress', 'New ordinary mailbox progress.', false],
    ['direct-wake', 'A wake already enqueued before the upgrade.', true],
  ] as const) {
    const entry = createMailboxEntry({
      to: legacyEntry.to,
      origin: legacyEntry.origin,
      messageUuid,
      deliveryMode: 'defer',
      message: { type: 'user', parent_tool_use_id: null, neoWakeEvent: wake, message: { content: text } },
    });
    assert.equal(enqueueMailboxEntry(jobs, entry).kind, 'enqueued');
  }
  const sdk = app.db.getSDKMessageRepo();
  app.jobProcessor.start();
  await waitUntil(
    () => notes().some(({ payload }) => payload.messageUuid === 'new-progress'),
    'ordinary mailbox progress did not join the held queue'
  );
  await waitUntil(
    () => sdk.getUserSendStatus(root, 'direct-wake') === 'deferred',
    'standalone wake did not reach the deferred transcript'
  );
  await app.jobProcessor.stop();
  assert.equal(sdk.getDeliveryContent(root, 'direct-wake')?.content, 'A wake already enqueued before the upgrade.');
  assert.equal(jobs.submissionReceipt(legacyKey, 'v1'), true, 'a standalone wake leaves the note pending');
  clock += 16 * 60_000;
  db.prepare('UPDATE sessions SET processing_state = ? WHERE id = ?').run(
    JSON.stringify({ status: 'processing', messageId: 'upgrade-turn', phase: 'thinking' }), root
  );
  await service.refreshDriverWork();
  await service.sweepPacks();
  assert.equal(jobs.submissionReceipt(legacyKey, 'v1'), true, 'the old timer does not release the note');
  await events.publish('session.updated', { sessionId: root, processingState: { status: 'idle' } });
  const adopted = mailbox().filter((text) => text.includes(legacyText));
  assert.equal(adopted.length, 1, 'the round adopts pending level-less progress');
  assert.match(adopted[0]!, /## P2 · Progress/);
  assert(adopted[0]!.includes(legacyId));
  assert(adopted[0]!.includes('New ordinary mailbox progress.'));
  const batchUuid = jobs.submissionReceipt<string>(legacyKey, 'v1');
  assert(typeof batchUuid === 'string', 'the original receipt points to the adopted round');
  assert.equal(jobs.getJob(original.id)?.payload.neoBatchUuid, batchUuid);
  assert.equal(legacy.holdOnce(legacyEntry, legacySubject), false);
  await service.sweepPacks();
  app.jobProcessor.start();
  await waitUntil(
    () => sdk.getUserSendStatus(root, batchUuid) === 'deferred',
    'adopted round did not reach the deferred transcript'
  );
  await app.jobProcessor.stop();
  const afterUpgrade = await hub.request<{ total: number; messages: { uuid: string; text: string }[] }>(
    'session.messages.byStatus', { sessionId: root, status: 'deferred' }
  );
  assert.deepEqual(
    afterUpgrade.messages.filter(({ text }) => text.includes(legacyText)).map(({ uuid, text }) => ({ uuid, text })),
    [{ uuid: batchUuid, text: adopted[0]! }]
  );
  (evidence.checks as unknown[]).push({
    name: 'level-less upgrade through direct intake, mailbox, grace and settle',
    legacyId, batchUuid, humanId, adopted, directWake: 'direct-wake',
  });

  const formerNeo = 'neo:00000000-0000-4000-8000-00000000a772';
  db.prepare(`
    INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata)
    SELECT ?, 'Former Neo', type, workspace_path, created_at, last_active_at, status, config, metadata
    FROM sessions WHERE id = ?
  `).run(formerNeo, root);
  const formerText = 'Progress intended for the former Neo session.';
  const formerEntry = createMailboxEntry({
    to: { kind: 'session', sessionId: formerNeo },
    origin: legacyEntry.origin,
    messageUuid: 'former-progress',
    message: { type: 'user', parent_tool_use_id: null, message: { content: formerText } },
  });
  assert.equal(legacy.holdOnce(formerEntry, legacySubject), true);
  const formerKey = `neo-note:${legacySubject}:former-progress:${formerNeo}`;
  assert.equal(legacy.hold({
    ...formerEntry,
    messageUuid: 'former-leveled-progress',
    message: { ...formerEntry.message, message: { content: 'Already classified progress.' } },
  }, undefined, {
    kind: 'todo.wait_ended', subject: { type: 'todo', id: 'former-todo' },
    since: clock, level: 2, latestOnly: false,
  }), true);
  db.prepare('UPDATE sessions SET processing_state = ? WHERE id = ?').run(
    JSON.stringify({ status: 'processing', messageId: 'former-turn', phase: 'thinking' }), formerNeo
  );
  await events.publish('session.updated', { sessionId: root, processingState: { status: 'idle' } });
  await service.sweepPacks();
  assert.equal(jobs.submissionReceipt(formerKey, 'v1'), true, 'a busy former recipient keeps its own grace');
  clock += 31 * 60_000;
  await service.sweepPacks();
  const formerReceipt = jobs.submissionReceipt(formerKey, 'v1');
  assert(typeof formerReceipt === 'string', 'a sweep delivers the pending note to its former Neo session');
  const formerRound = jobs.getLatestByPayload('mailbox', { messageUuid: formerReceipt });
  assert.equal((formerRound?.payload.to as { sessionId: string }).sessionId, formerNeo);
  const formerBody = (formerRound?.payload.message as { message: { content: string } }).message.content;
  assert.match(formerBody, /## P2 · Progress/);
  assert(formerBody.includes(formerText));
  assert(!formerBody.includes('## P3'));
  assert(!formerBody.includes('Already classified progress.'));
  assert(mailbox().every((text) => !text.includes(formerText)));
  assert.equal(legacy.holdOnce(formerEntry, legacySubject), false);
  app.jobProcessor.start();
  await waitUntil(
    () => sdk.getUserSendStatus(formerNeo, formerReceipt) === 'deferred',
    'the former recipient did not receive its deferred round'
  );
  await app.jobProcessor.stop();
  const formerTranscript = await hub.request<{ messages: { uuid: string; text: string }[] }>(
    'session.messages.byStatus', { sessionId: formerNeo, status: 'deferred' }
  );
  assert.equal(formerTranscript.messages.find(({ uuid }) => uuid === formerReceipt)?.text, formerBody);
  (evidence.checks as unknown[]).push({
    name: 'legacy progress keeps its intended session after rebinding',
    formerNeo, formerReceipt, formerTranscript,
  });

  const oversizedText = 'Historical log: ' + '界'.repeat(30_000) + '\nEnd of historical log.';
  const oversizedEntry = createMailboxEntry({
    to: legacyEntry.to,
    origin: legacyEntry.origin,
    messageUuid: 'oversized-progress',
    message: { type: 'user', parent_tool_use_id: null, message: { content: oversizedText } },
  });
  assert.equal(legacy.holdOnce(oversizedEntry, legacySubject), true);
  const oversizedKey = `neo-note:${legacySubject}:oversized-progress:${root}`;
  await events.publish('session.updated', { sessionId: root, processingState: { status: 'idle' } });
  const oversizedReceipt = jobs.submissionReceipt(oversizedKey, 'v1');
  assert(typeof oversizedReceipt === 'string');
  const oversizedJob = jobs.getLatestByPayload('mailbox', { messageUuid: oversizedReceipt });
  assert(oversizedJob);
  const oversizedBody = (oversizedJob.payload.message as { message: { content: unknown } }).message.content;
  assert(Buffer.byteLength(JSON.stringify(oversizedBody)) <= 64 * 1024, 'the adopted round is bounded before delivery');
  assert(Array.isArray(oversizedBody));
  const handoff = oversizedBody.find((block) => block.type === 'text' && block.text.startsWith('{"handoffFiles":'));
  assert(handoff, 'the full log has a handoff');
  const [reference] = JSON.parse(handoff.text).handoffFiles;
  app.jobProcessor.start();
  await waitUntil(
    () => sdk.getUserSendStatus(root, oversizedReceipt) === 'deferred',
    'the bounded round did not reach the transcript'
  );
  await app.jobProcessor.stop();
  const oversizedTranscript = await hub.request<{ messages: { uuid: string; text: string }[] }>(
    'session.messages.byStatus', { sessionId: root, status: 'deferred' }
  );
  const preview = oversizedTranscript.messages.find(({ uuid }) => uuid === oversizedReceipt)?.text;
  assert(preview?.includes('Read the complete round with handoff.read'));
  assert(Buffer.byteLength(preview) < 64 * 1024);
  assert.equal(sdk.getDeliveryContent(root, oversizedReceipt)?.content instanceof Array, true);
  assert(Buffer.byteLength(JSON.stringify(sdk.getDeliveryContent(root, oversizedReceipt)?.content)) < 64 * 1024);
  const complete = await hub.request<{ kind: string; data: string; complete: boolean }>('operation.invoke', {
    name: 'handoff.read', input: { reference },
  });
  assert.equal(complete.kind, 'read');
  assert.equal(complete.complete, true);
  const restored = JSON.parse(Buffer.from(complete.data, 'base64').toString());
  assert.deepEqual(restored.find((block: { text?: string }) => block.text === oversizedText), {
    type: 'text', text: oversizedText,
  });
  assert.equal(legacy.holdOnce(oversizedEntry, legacySubject), false);
  (evidence.checks as unknown[]).push({
    name: 'oversized adopted progress is bounded before mailbox and SDK persistence',
    oversizedReceipt, previewBytes: Buffer.byteLength(preview), handoffBytes: reference.byteLength,
  });

  const cancelledText = 'Cancelled progress must not reach the former session.';
  const cancelledId = 'cancelled-legacy-progress';
  assert(legacy.hold(createMailboxEntry({
    to: formerEntry.to,
    origin: formerEntry.origin,
    messageUuid: cancelledId,
    message: { type: 'user', parent_tool_use_id: null, message: { content: cancelledText } },
  })));
  const cancelled = await app.db.gateway.run(sdkDeliveryTeardown, { sessionId: formerNeo });
  assert(cancelled.deleted.some((row) => JSON.parse(row.payload).messageUuid === cancelledId));
  clock += 31 * 60_000;
  await service.sweepPacks();
  assert.equal(
    jobs.listJobs({ queue: 'mailbox' }).filter(({ payload }) => JSON.stringify(payload).includes(cancelledText)).length,
    0
  );
  (evidence.checks as unknown[]).push({ name: 'cancelled legacy progress never joins a round', cancelledId });

  const activeText = 'Active Neo still gets this update when legacy discovery fails.';
  await service.attend({
    kind: 'todo.wait_ended', subject: { type: 'todo', id: 'active-progress' },
    since: clock, facts: { text: activeText },
  });
  db.prepare('UPDATE sessions SET processing_state = ? WHERE id = ?').run(JSON.stringify({ status: 'idle' }), root);
  failLegacyRead = true;
  try {
    await service.sweepPacks();
  } finally {
    failLegacyRead = false;
  }
  assert.equal(legacyReadFailures, 1);
  assert.equal(mailbox().filter((text) => text.includes(activeText)).length, 1);
  (evidence.checks as unknown[]).push({ name: 'active round still delivers after legacy discovery fails', legacyReadFailures });

  const round = service['attentionRound'];
  db.prepare('UPDATE sessions SET processing_state = ? WHERE id = ?').run(JSON.stringify({ status: 'idle' }), formerNeo);
  const holdFormerProgress = (id: string, text: string) => {
    assert(legacy.holdOnce(createMailboxEntry({
      to: formerEntry.to, origin: formerEntry.origin, messageUuid: id,
      message: { type: 'user', parent_tool_use_id: null, message: { content: text } },
    }), legacySubject));
    return `neo-note:${legacySubject}:${id}:${formerNeo}`;
  };
  const coalescedKey = holdFormerProgress('coalesced-sweep', 'Former recipient progress during a turn settlement.');
  await Promise.all([round.trigger('sweep'), round.trigger('p1'), round.trigger('settled')]);
  const coalescedRound = jobs.submissionReceipt(coalescedKey, 'v1');
  assert(typeof coalescedRound === 'string', 'an overlapping sweep still reaches the former recipient');
  (evidence.checks as unknown[]).push({ name: 'settlement and P1 preserve former-session sweep', coalescedRound });

  const staleId = 'stale-legacy-plan';
  const staleText = 'Former recipient progress before replacement.';
  const freshText = 'Former recipient progress after replacement.';
  const staleKey = holdFormerProgress(staleId, staleText);
  const staleJob = jobs.getLatestByPayload('neo_notes', { messageUuid: staleId });
  assert(staleJob);
  beforeRoundCommit = (sessionId) => {
    if (sessionId !== formerNeo) return;
    beforeRoundCommit = undefined;
    db.prepare("UPDATE job_queue SET payload = json_set(payload, '$.message.message.content', ?) WHERE id = ?")
      .run(freshText, staleJob.id);
    void round.trigger('settled');
  };
  await round.trigger('sweep');
  const retriedRound = jobs.submissionReceipt(staleKey, 'v1');
  assert(typeof retriedRound === 'string', 'a pending settlement does not suppress retrying a stale former-session round');
  const formerJobs = jobs.listActiveByPayload('mailbox', { 'to.sessionId': formerNeo });
  assert.equal(formerJobs.filter(({ payload }) => JSON.stringify(payload).includes(freshText)).length, 1);
  assert(formerJobs.every(({ payload }) => !JSON.stringify(payload).includes(staleText)));
  (evidence.checks as unknown[]).push({ name: 'settlement preserves stale former-session retry', retriedRound });

  evidence.passed = true;
  console.log(`PASS: ${(evidence.checks as unknown[]).length} sweep scenarios`);
} catch (error) {
  evidence.error = String(error);
  throw error;
} finally {
  await transport?.close();
  hub.cleanup();
  await service?.dispose();
  await app?.cleanup();
  evidence.resourcesStopped = true;
  Date.now = realNow;
  writeFileSync(
    join(run, 'evidence/neo-attention-sweep.json'),
    JSON.stringify(evidence, null, 2)
  );
}
