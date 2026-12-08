import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { GoalRoundRepository } from '../../../packages/daemon/src/storage/repositories/goal-round-repository.ts';
import { GoalStepRepository } from '../../../packages/daemon/src/storage/repositories/goal-step-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

type Mark = { kind: string; goalId: string; at: number };
type Page = { cursor: string; marks: Mark[]; markKinds: string[] };

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
for (const name of ['data', 'bin', 'evidence']) mkdirSync(join(run, name), { recursive: true });
copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin/gh'));
process.env.PATH = `${join(run, 'bin')}:${process.env.PATH}`;
const app = await createDaemonApp({
  config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }), disableWorktrees: true },
  verbose: false,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
const evidence: Record<string, unknown> = {};
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
});
try {
  assert.notEqual(app.server.port, 8399);
  await app.jobProcessor.stop();
  hub.registerTransport(transport);
  await transport.initialize();
  const live: Mark[] = [];
  hub.onEvent('work.activity', (page) => live.push(...((page as Page).marks ?? [])));
  await hub.request('channel.join', { channel: 'work.activity' });
  const call = <T>(name: string, input: object = {}) => hub.request<T>('operation.invoke', { name, input });
  const read = (cursor?: string) => call<Page>('work.activity.read', { marks: true, ...(cursor && { cursor }) });
  const { sessionId: ownerSessionId } = await call<{ sessionId: string }>('neo.open');
  const before = await read();
  let cursor = before.cursor;
  const observe = async (label: string, ids: string[], liveFrom: number) => {
    const page = await read(cursor);
    evidence[label] = page;
    assert.deepEqual(page.marks.map((mark) => [mark.kind, mark.goalId]).sort(), ids.map((id) => ['goal.changed', id]).sort(), label);
    assert.deepEqual(page.markKinds, ['desktop', 'goal', 'schedule'], 'goal support on delta pages');
    cursor = page.cursor;
    const deadline = Date.now() + 3000;
    while (live.length < liveFrom + ids.length && Date.now() < deadline) await Bun.sleep(20);
    assert.deepEqual(live.slice(liveFrom), page.marks, `${label} publishes to the joined client`);
  };
  const change = async (label: string, ids: string[], write: () => unknown) => {
    const liveFrom = live.length;
    await write();
    await observe(label, ids, liveFrom);
  };

  const createGoal = async (owner: string) => {
    const created = await call<{ accepted: boolean; goal: { id: string } }>('goal.session.create', {
      ownerSessionId: owner,
      title: 'Verify goal activity',
      doneTest: 'The activity stream receives the goal change.',
      planner: { provider: 'anthropic', model: 'sonnet', effort: 'off' },
      sink: { id: 'neo.todo', settings: {} },
    });
    assert(created.accepted, JSON.stringify(created));
    return created.goal.id;
  };
  const firstLive = live.length;
  const goal = await createGoal(ownerSessionId);
  await observe('append event on goal create', [goal], firstLive);
  assert.deepEqual(before.markKinds, ['desktop', 'goal', 'schedule'], 'goal support on snapshots');

  const db = app.db.getDatabase();
  const rounds = new GoalRoundRepository(db);
  const steps = new GoalStepRepository(db);
  await change('place round', [goal], async () => {
    assert.equal((await rounds.place(goal, 'proof-round', Date.now())).roundId, 'proof-round');
  });
  await change('link round', [goal], () => rounds.link('proof-round', ownerSessionId));

  const createStep = (id: string) => steps.create({ id, goalId: goal, title: id, doneWhen: 'Done', instruction: 'Do it', createdAt: Date.now() });
  await createStep('handoff');
  await createStep('held');
  await createStep('refused');
  await change('sink link', [goal], () => steps.applyReceipt('handoff', { ref: 'proof-todo' }, Date.now()));
  await change('held note', [goal], () => steps.applyReceipt('held', { held: 'Awaiting approval' }, Date.now()));
  await change('refused receipt', [goal], () => steps.applyReceipt('refused', { reason: 'Refused' }, Date.now()));
  db.prepare("INSERT INTO neo_matters (id, session_id, title, request, created_at, updated_at) VALUES ('proof-ask', ?, '', '', 1, 1)").run(ownerSessionId);
  db.exec("INSERT INTO neo_todos (id, matter_id, position, title, done_when, state, created_at, updated_at) VALUES ('proof-todo', 'proof-ask', 1, '', '', 'doing', 1, 1)");
  db.prepare("INSERT INTO neo_todo_sessions (todo_id, target, ref) VALUES ('proof-todo', '{}', ?)").run(JSON.stringify({ adapter: 'hyperneo', id: ownerSessionId }));
  await change('file handoff', [goal], async () => {
    assert(await steps.fileHandoff('handoff', ownerSessionId, { outcome: 'done', handoff: 'Filed' }));
  });
  const report = (revision: number, outcome?: string) => call<{ applied: boolean }>('goal.step.report', {
    stepId: 'handoff', revision, working: !outcome, note: 'Working', ...(outcome && { outcome, handoff: 'Done' }),
  });
  await change('working status without outcome', [goal], async () => assert((await report(2)).applied));
  await change('stale status', [], async () => assert(!(await report(1)).applied));
  await change('settled status with outcome', [goal], async () => assert((await report(3, 'done')).applied));
  await change('queue goal place after round end', [goal], async () => assert(await rounds.end('proof-round', 'proof-question', null, Date.now())));

  const createSession = async (title: string) => {
    const session = app.db.getSession(ownerSessionId)!;
    const id = crypto.randomUUID();
    await app.db.createSession({ ...session, id, title });
    return id;
  };
  const parent = await createSession('Parent');
  const child = await createSession('Child');
  const deleteOwner = await createSession('Owner to delete');
  const anotherChild = await createSession('Child of deleted session');
  const newGoal = async (owner: string) => {
    const liveFrom = live.length;
    const id = await createGoal(owner);
    await observe(`create goal ${id}`, [id], liveFrom);
    return id;
  };
  const childGoal = await newGoal(child);
  const deletedGoal = await newGoal(deleteOwner);
  const secondDeletedGoal = await newGoal(deleteOwner);
  const survivingGoal = await newGoal(anotherChild);
  await change('set parent', [childGoal], () => app.db.setSessionParent(child, parent));
  await change('unchanged parent', [], () => app.db.setSessionParent(child, parent));
  await change('detach from parent', [childGoal], () => app.db.detachSessionFromParent(child));
  await change('set parent again', [childGoal], () => app.db.setSessionParent(child, parent));
  await change('archive parent detaches children', [childGoal], async () => {
    await app.db.updateSession(parent, { status: 'archived' });
    assert.equal(app.db.getSession(parent)?.status, 'archived');
  });
  await change('link child to owner to delete', [survivingGoal], () => app.db.setSessionParent(anotherChild, deleteOwner));
  await change('delete owner and detach its child', [deletedGoal, secondDeletedGoal, survivingGoal], async () => {
    await app.db.deleteSession(deleteOwner);
    assert(!app.db.getSession(deleteOwner));
  });
  console.log(`PASS: ${Object.keys(evidence).length} goal activity checks over RPC; ${live.length} goal changes received on the channel`);
} finally {
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
  await transport.close();
  await app.cleanup();
}
