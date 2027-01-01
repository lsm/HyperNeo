import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NEO_CLONE_LIMIT } from '../../../packages/daemon/src/lib/neo/attention/clone.ts';
import { NEO_PACK_SWEEP } from '../../../packages/daemon/src/lib/neo/pack-sweep.ts';
import { NeoMatterRepository } from '../../../packages/daemon/src/storage/repositories/neo-matter-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';

type Reply = Record<string, unknown>;
type App = Awaited<ReturnType<typeof createDaemonApp>>;
const MINUTE = 60_000;
const run = resolve(process.argv.at(-1)!);
const crashing = process.argv[2] === 'crash';
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));

let timeUp: (() => void) | undefined;
const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((callback: () => void, wait?: number, ...rest: unknown[]) => {
  if (wait === NEO_CLONE_LIMIT) timeUp = callback;
  return realTimeout(callback, wait, ...(rest as []));
}) as typeof setTimeout;

const cases: Record<string, unknown> = {};
const boot = async () => {
  const app = await createDaemonApp({
    config: {
      ...getConfig({
        port: 0,
        host: '127.0.0.1',
        dbPath: join(run, 'data/daemon.db'),
        workspaceRoot: run,
      }),
      disableWorktrees: true,
    },
    verbose: false,
  });
  assert(app.server.port > 0 && app.server.port !== 8399);
  await app.spaceRuntimeService?.ready();
  await app.jobProcessor.stop();
  return app;
};
const until = async (what: string, ready: () => boolean, limit = 15_000) => {
  const deadline = Date.now() + limit;
  while (!ready()) {
    assert(Date.now() < deadline, `timed out waiting until ${what}`);
    await Bun.sleep(25);
  }
};

function drive(app: App, root: string) {
  const db = app.db.getDatabase();
  const mail = (to: string) =>
    (
      db
        .prepare(
          `SELECT json_extract(payload, '$.message.message.content') AS text FROM job_queue
            WHERE queue = 'mailbox' AND json_extract(payload, '$.to.sessionId') = ?
            ORDER BY created_at, rowid`
        )
        .all(to) as { text: string }[]
    ).map(({ text }) => String(text).replaceAll('\\"', '"'));
  const rounds = () => mail(root).filter((text) => text.includes('# Neo attention round'));
  const helpers = () =>
    (
      db
        .prepare("SELECT id FROM sessions WHERE id LIKE 'neo:clone:%' ORDER BY created_at, rowid")
        .all() as { id: string }[]
    ).map(({ id }) => id);
  const given = () =>
    (
      db
        .prepare(
          `SELECT json_extract(payload, '$.neoAttention.subject.id') AS id,
                  json_extract(payload, '$.neoAttention.handed') AS handed
             FROM job_queue WHERE queue = 'neo_notes' AND status = 'pending'
              AND json_extract(payload, '$.neoAttention.handed') IS NOT NULL ORDER BY id`
        )
        .all() as { id: string; handed: number }[]
    ).map(({ id, handed }) => `${id}:${handed}`);
  type Door = (name: string, input: object) => Promise<Reply>;
  const doors = new Map<string, Promise<Door>>();
  const door = (id: string) => {
    if (!doors.has(id)) doors.set(id, openDoor(id));
    return doors.get(id)!;
  };
  const openDoor = async (id: string): Promise<Door> => {
    const session = await app.sessionManager.getSessionForControl(id);
    const server = (await session!.getOperationMcpServer())!;
    const client = new Client({ name: 'acceptance-proof', version: '1' });
    const [left, right] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(right);
    await client.connect(left);
    return async (name: string, input: object) => {
      const reply = await client.callTool({ name: 'invoke', arguments: { name, input } });
      assert(Array.isArray(reply.content) && reply.content[0]?.type === 'text');
      return JSON.parse(reply.content[0].text) as Reply;
    };
  };
  const status = async (id: string, value: 'processing' | 'idle') => {
    const processingState = { status: value };
    app.db.updateSession(id, { processingState: JSON.stringify(processingState) } as never);
    await app.internalEventBus.publish('session.updated', {
      sessionId: id,
      processingState,
    } as never);
  };
  const endTurn = async (helper: string) => {
    await status(helper, 'processing');
    await app.db.saveSDKMessage(helper, {
      type: 'result',
      subtype: 'success',
      is_error: false,
      uuid: crypto.randomUUID(),
      session_id: helper,
      duration_ms: 1,
      duration_api_ms: 1,
      num_turns: 1,
      result: 'done',
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
    } as never);
    await status(helper, 'idle');
    await closed(helper);
  };
  const closed = (helper: string) =>
    until('the helper is closed', () =>
      ['ended', 'archived'].includes(app.db.getSession(helper)?.status ?? '')
    );
  const started = async (count: number) => {
    await until(`helper ${count} has its brief`, () => {
      const id = helpers()[count - 1];
      return !!id && mail(id).length > 0;
    });
    assert.equal(helpers().length, count);
    const id = helpers()[count - 1]!;
    return { id, brief: mail(id).join('\n'), call: await door(id) };
  };
  const sweep = async () => {
    const job = app.jobProcessor['handlers'].get(NEO_PACK_SWEEP);
    assert(job, 'the daemon registers its sweep');
    await job.handler({ id: crypto.randomUUID(), queue: NEO_PACK_SWEEP, payload: {} } as never);
    await Bun.sleep(300);
  };
  return { db, mail, rounds, helpers, given, door, status, endTurn, closed, started, sweep };
}

const names = (letter: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${letter}${index + 1}`);
const about = (text: string, ids: string[]) =>
  ids.filter((id) => text.includes(`Report about ${id}.`));
const marker = join(run, 'crash-ready.json');
const save = () =>
  writeFileSync(
    join(run, 'evidence', crashing ? 'neo-helper-live.json' : 'neo-helper-crash.json'),
    JSON.stringify(cases, null, 2)
  );

async function live() {
  const app = await boot();
  const manager = app.sessionManager;
  const root = await manager.createSession({
    sessionId: `neo:${crypto.randomUUID()}`,
    title: 'Neo',
  });
  const neo = drive(app, root);
  neo.db.prepare("INSERT INTO neo_session_bindings (session_id, kind) VALUES (?, 'neo')").run(root);
  const matters = new NeoMatterRepository(neo.db);
  const workers = new NeoTodoSessionRepository(neo.db);
  const since = Date.now() - 5 * MINUTE;
  const workerOf = new Map<string, string>();
  const openMatter = (id: string) =>
    matters.openMatter({
      id,
      sessionId: root,
      projectId: null,
      originMessageId: null,
      title: id,
      request: 'Synthetic work',
      createdAt: since,
    });
  const addTodo = async (id: string, matterId = id) => {
    if (matterId === id) openMatter(id);
    const worker = await manager.createSession({ sessionId: crypto.randomUUID(), title: id });
    const todo = matters.addTodo(
      id,
      matterId,
      {
        title: id,
        doneWhen: 'Observed',
        check: null,
        named: null,
        instruction: 'Do the synthetic step.',
        approvedAt: since,
        dependsOn: [],
      },
      since
    );
    const ref = { adapter: 'hyperneo', id: worker };
    workers.create(id, { verb: 'send', ref });
    workers.recordRef(id, ref, since);
    workers.recordNudge(id, { since, nudges: 0, live: 'running' });
    matters.updateTodo(todo, { state: 'doing', startedAt: since }, since);
    workerOf.set(id, worker);
  };
  const report = async (id: string, kind = 'done', text = `Report about ${id}.`) => {
    const reply = await (await neo.door(workerOf.get(id)!))('message.send', { to: root, kind, text });
    assert.equal(reply.kind, 'accepted', JSON.stringify(reply));
  };
  const age = (id: string, by: number) =>
    neo.db
      .prepare(
        `UPDATE job_queue SET created_at = ? WHERE queue = 'neo_notes' AND status = 'pending'
          AND json_extract(payload, '$.neoAttention.subject.id') = ?`
      )
      .run(Date.now() - by, id);
  const all = (text: string) => about(text, [...workerOf.keys()]);
  const say = (todoId: string, outcome = 'handled') => ({
    todoId,
    outcome,
    sentence: `Helper sentence about ${todoId}.`,
  });
  const a = names('a', 6);
  const b = names('b', 2);
  const c = names('c', 5);
  const x = names('x', 3);
  const d = names('d', 10);
  const e = names('e', 9);
  for (const id of [...a, ...b, ...c, ...d, ...e, 'stalled']) await addTodo(id);
  openMatter('x');
  for (const id of x) await addTodo(id, 'x');
  const asNeo = await neo.door(root);
  await neo.status(root, 'processing');

  for (const id of a.slice(0, 5)) await report(id);
  for (const id of a.slice(0, 5)) age(id, 4 * MINUTE);
  await neo.sweep();
  cases['5 chores, oldest 4 minutes'] = { helpers: neo.helpers().length, neoRounds: neo.rounds() };
  assert.deepEqual(cases['5 chores, oldest 4 minutes'], { helpers: 0, neoRounds: [] });

  const sixth = Date.now();
  await report('a6');
  const first = await neo.started(1);
  cases['a sixth arrives while Neo is in a long turn'] = {
    helperGot: all(first.brief),
    afterMs: Date.now() - sixth,
    neoRounds: neo.rounds().length,
  };
  assert.deepEqual(all(first.brief).sort(), a);
  assert.equal(neo.rounds().length, 0);
  for (const id of a) assert.deepEqual(await first.call('neo.helper.report', say(id)), { ok: true });
  await neo.endTurn(first.id);

  await report('b1');
  age('b1', 5 * MINUTE - 4_000);
  const fiveMinutes = Date.now() + 4_000;
  await report('b2');
  const second = await neo.started(2);
  cases['one chore has waited 5 minutes'] = {
    helperGot: all(second.brief),
    msAfterTheMark: Date.now() - fiveMinutes,
  };
  assert(Date.now() >= fiveMinutes, 'not before the mark');
  assert.deepEqual(all(second.brief).sort(), b);

  assert.equal((await asNeo('neo.matter.read', { matterId: 'x' })).heldBy, undefined);
  for (const id of [...x, ...c]) await report(id);
  for (const id of b) await second.call('neo.helper.report', say(id));
  await neo.endTurn(second.id);
  const third = await neo.started(3);
  cases["8 chores, 3 on Neo's matter"] = { helperGot: all(third.brief) };
  assert.deepEqual(all(third.brief).sort(), c);

  await report('c1', 'done', 'Second report about c1.');
  await neo.sweep();
  await neo.status(root, 'idle');
  await neo.status(root, 'processing');
  await neo.status(root, 'idle');
  const whileHeld = neo.rounds().join('\n');
  assert.deepEqual(all(whileHeld).sort(), x, "Neo gets its own matter's items, not the helper's");
  assert.doesNotMatch(whileHeld, /Second report/);
  assert.equal(neo.helpers().length, 3);
  assert.deepEqual(await third.call('neo.helper.report', say('c1')), { ok: true });
  await neo.sweep();
  const afterDone = neo.rounds().join('\n');
  assert.equal(afterDone.match(/Second report about c1/g)?.length, 1);
  cases['a second report arrives for a held matter'] = {
    neoRoundsWhileHeld: whileHeld,
    afterTheHelperIsDone: neo.rounds().at(-1),
  };

  const taken = (reply: Reply) =>
    reply.code === 'forbidden' && /Neo has taken this back/.test(String(reply.message));
  const before = neo.rounds().length;
  await report('c2', 'failed', 'Failure on c2.');
  await until('the failure reaches Neo', () => neo.rounds().length > before);
  const afterFailure = await third.call('neo.todo.continue', { todoId: 'c2', message: 'Go on.' });
  cases["a held matter's worker reports a failure"] = {
    neoGot: neo.rounds().at(-1),
    helperNextChange: afterFailure,
  };
  assert.match(neo.rounds().at(-1)!, /## P1[\s\S]*Failure on c2/);
  assert(taken(afterFailure), JSON.stringify(afterFailure));

  const toWorker = () =>
    (
      neo.db
        .prepare("SELECT message FROM work_delivery_inputs WHERE todo_id = 'c3'")
        .all() as { message: string }[]
    ).filter(({ message }) => /Neo says|Helper says/.test(message)).length;
  const neoContinues = await asNeo('neo.todo.continue', { todoId: 'c3', message: 'Neo says go.' });
  const sentByNeo = toWorker();
  const helperContinues = await third.call('neo.todo.continue', {
    todoId: 'c3',
    message: 'Helper says go.',
  });
  cases['Neo continues a worker on a held matter'] = {
    neoOk: neoContinues.ok,
    messagesToTheWorker: toWorker(),
    helper: helperContinues,
  };
  assert.equal(neoContinues.ok, true, JSON.stringify(neoContinues));
  assert.equal(sentByNeo, 1);
  assert.equal(toWorker(), 1);
  assert(taken(helperContinues));

  const refused: Record<string, unknown> = {};
  for (const [name, input] of [
    ['neo.question.ask', { todoId: 'c4', text: 'Which host?', kind: 'choice', options: ['Use the current host'] }],
    ['neo.todo.add', { matterId: 'c4', todos: [] }],
    ['work.send', { ref: { adapter: 'hyperneo', id: workerOf.get('c4') }, text: 'Go on.' }],
    ['message.send', { to: workerOf.get('c4'), text: 'Go on.' }],
  ] as const) {
    refused[name] = (await third.call(name, input)).code;
    assert.equal(refused[name], 'forbidden', name);
  }
  cases['the helper asks the human, adds a step or sends directly'] = refused;

  const unchecked = await third.call('neo.todo.done', { todoId: 'c4', reason: 'Looks done.' });
  assert.notEqual(unchecked.ok, true);
  assert.equal(matters.getTodo('c4')!.state, 'doing');
  assert.deepEqual(await third.call('neo.helper.report', say('c4', 'needs_neo')), { ok: true });
  cases['the helper marks a todo with no check done'] = { refusal: unchecked, passedToNeo: true };

  const roundsBefore = neo.rounds().length;
  assert.deepEqual(await third.call('neo.helper.report', say('c5')), { ok: true });
  const readByNeo = await asNeo('neo.todo.read', { todoId: 'c5' });
  cases['the human asks about a finished item before any round'] = {
    newRounds: neo.rounds().length - roundsBefore,
    helperSaid: readByNeo.helperSaid,
  };
  assert.equal(neo.rounds().length, roundsBefore);
  assert.match(JSON.stringify(readByNeo.helperSaid), /Helper sentence about c5/);

  await neo.status(root, 'processing');
  for (const id of d) await report(id);
  await neo.endTurn(third.id);
  const fourth = await neo.started(4);
  assert.deepEqual(d.filter((id) => fourth.brief.includes(`Report about ${id}.`)), d);
  await fourth.call('neo.helper.report', say('d1'));
  await fourth.call('neo.helper.report', say('d2'));
  await fourth.call('neo.helper.report', say('d3', 'needs_neo'));
  assert(timeUp, 'the daemon armed the 15-minute limit');
  timeUp();
  await neo.closed(fourth.id);
  const fifth = await neo.started(5);
  assert.deepEqual(d.filter((id) => fifth.brief.includes(`Report about ${id}.`)), d.slice(3));
  assert.equal(fifth.brief.match(/a helper had this and stopped before reporting/g)?.length, 7);
  await neo.status(root, 'idle');
  await neo.sweep();
  const afterTimeout = neo.rounds().join('\n');
  for (const id of ['d1', 'd2', 'd3'])
    assert.equal(afterTimeout.match(new RegExp(`Helper sentence about ${id}\\.`, 'g'))?.length, 1);
  assert.deepEqual(about(afterTimeout, d), ['d3'], 'only the passed-on original');
  cases['the helper reports 3 of 10, then runs out of time'] = {
    freshHelperGot: d.filter((id) => fifth.brief.includes(`Report about ${id}.`)),
    neoGot: neo.rounds().slice(roundsBefore),
  };

  await neo.status(root, 'processing');
  for (const id of e) await report(id);
  matters.updateTodo(
    matters.getTodo('stalled')!,
    { state: 'blocked', blockedBy: 'stalled' },
    Date.now()
  );
  for (const id of d.slice(3)) await fifth.call('neo.helper.report', say(id));
  await neo.endTurn(fifth.id);
  const sixthHelper = await neo.started(6);
  assert.deepEqual(e.filter((id) => sixthHelper.brief.includes(`Report about ${id}.`)), e);
  assert.match(sixthHelper.brief, /Todo "stalled" \(stalled\) is still stalled/);
  await sixthHelper.call('neo.helper.report', say('e1'));
  await sixthHelper.call('neo.helper.report', say('e2'));
  await sixthHelper.call('neo.helper.report', say('e3', 'needs_neo'));
  const woke = await sixthHelper.call('neo.todo.continue', {
    todoId: 'stalled',
    message: 'Helper says go.',
  });
  assert.equal(woke.ok, true, JSON.stringify(woke));
  matters.updateTodo(
    matters.getTodo('stalled')!,
    { state: 'doing', blockedBy: null, blockedReason: null },
    Date.now()
  );
  save();
  writeFileSync(
    marker,
    JSON.stringify({ root, helper: sixthHelper.id, rounds: neo.rounds().length, given: neo.given() })
  );
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}

if (crashing) {
  await live().catch((error) => {
    save();
    console.error(error);
    process.exit(1);
  });
}

assert(!existsSync(join(run, 'data')));
mkdirSync(join(run, 'evidence'));
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o755);
const child = Bun.spawn([process.execPath, import.meta.path, 'crash', run], {
  stdout: 'inherit',
  stderr: 'inherit',
});
process.on('exit', () => child.kill('SIGKILL'));
while (!existsSync(marker)) {
  assert.equal(child.exitCode, null, 'the first daemon exited before it was killed');
  await Bun.sleep(100);
}
await Bun.sleep(200);
child.kill('SIGKILL');
await child.exited;
assert.equal(child.signalCode, 'SIGKILL');

const crash = (await Bun.file(marker).json()) as {
  root: string;
  helper: string;
  rounds: number;
  given: string[];
};
const app = await boot();
try {
  const neo = drive(app, crash.root);
  const left = [...names('e', 9).slice(3), 'stalled'];
  assert.deepEqual(crash.given, left.map((id) => `${id}:1`).sort());
  await neo.status(crash.root, 'idle');
  const seventh = await neo.started(7);
  await neo.sweep();
  await neo.sweep();
  assert.equal(neo.helpers().length, 7, 'one fresh helper');
  const got = left.filter((id) =>
    seventh.brief.includes(id === 'stalled' ? 'Todo "stalled" (stalled)' : `Report about ${id}.`)
  );
  const toNeo = neo.rounds().slice(crash.rounds).join('\n');
  const old = app.db.getSession(crash.helper)?.status;
  const resumed = app.db
    .getJobQueueRepo()
    .listActiveByPayload('message_delivery', { sessionId: crash.helper }).length;
  cases['3 of 10 reported, then the daemon crashes'] = {
    freshHelperGot: got,
    oldHelper: old,
    oldHelperTurnsWaiting: resumed,
    neoGot: toNeo,
  };
  assert.deepEqual(got, left);
  assert.equal(seventh.brief.match(/a helper had this and stopped before reporting/g)?.length, 7);
  assert(['ended', 'archived'].includes(old ?? ''));
  assert.equal(resumed, 0);
  for (const id of ['e1', 'e2', 'e3'])
    assert.equal(toNeo.match(new RegExp(`Helper sentence about ${id}\\.`, 'g'))?.length, 1);
  assert.deepEqual(about(toNeo, names('e', 9)), ['e3']);
  assert.doesNotMatch(toNeo, /Todo "stalled"/);
  cases["a stalled todo's worker was woken, then the daemon crashes"] = {
    line: seventh.brief.split('\n').find((line) => line.includes('Todo "stalled" (stalled)')),
    stateAfterRestart: new NeoMatterRepository(neo.db).getTodo('stalled')!.state,
  };

  const before = neo.rounds().length;
  await neo.endTurn(seventh.id);
  await until('the items reach Neo', () => neo.rounds().length > before);
  await neo.sweep();
  const twice = neo.rounds().slice(before).join('\n');
  cases['an item came back unfinished from two helpers'] = {
    helpers: neo.helpers().length,
    neoGot: twice,
  };
  assert.equal(neo.helpers().length, 7, 'no third helper');
  for (const id of left.slice(0, -1))
    assert.equal(twice.match(new RegExp(`Report about ${id}\\.`, 'g'))?.length, 1);
  assert.match(twice, /Todo "stalled" \(stalled\)/);
  assert.deepEqual(neo.given(), []);
  console.log('PASS every acceptance row of the helper design except the tool list');
} finally {
  save();
  await app.cleanup();
}
