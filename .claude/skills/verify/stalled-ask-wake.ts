process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { InternalEventBus, type DaemonInternalEventMap } from '../../../packages/daemon/src/lib/internal-event-bus.ts';
import { createMailboxDeliveryHandler } from '../../../packages/daemon/src/lib/mailbox/delivery.ts';
import { createCleanupHandler } from '../../../packages/daemon/src/lib/job-handlers/cleanup.handler.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { SessionGoalRepository } from '../../../packages/daemon/src/storage/repositories/session-goal-repository.ts';
import { neoDerivedId } from '../../../packages/daemon/src/lib/neo/derived-id.ts';
import { refreshNeoDriverWork } from '../../../packages/daemon/src/lib/neo/driver-refresh.ts';

const [revision] = process.argv.slice(2, -1);
const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const dir of ['home', 'workspace', 'bin', 'evidence']) mkdirSync(join(run, dir), { recursive: true });
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));
process.env.PATH = join(run, 'bin') + ':' + process.env.PATH;
const hour = 3_600_000, at = Date.now(), realNow = Date.now;
const roundDelay = 10 * 60_000;
let clock = at;
const proofNow = () => clock;
Date.now = proofNow;
const evidence: Record<string, unknown> = { head: revision ?? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), checks: [] };
const config = getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'workspace') });
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let service: ReturnType<typeof createNeoService> | undefined;
const open = async () => {
  app = await createDaemonApp({ config: { ...config, disableWorktrees: true, disableGoalProcessing: true }, verbose: false });
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  (evidence.ports ??= [] as number[]);
  (evidence.ports as number[]).push(app.server.port!);
  service = createNeoService(app.db, app.sessionManager, app.messageHub, new InternalEventBus<DaemonInternalEventMap>());
};
const close = async () => { await service?.dispose(); service = undefined; await app?.cleanup(); app = undefined; };
const refresh = () => refreshNeoDriverWork(service!);
const root = 'neo:00000000-0000-4000-8000-000000008419';
const idle = 'This matter has nothing in progress. Add the next todo, or settle it.';
const legacyIdleUuid = (step: number) => neoDerivedId(JSON.stringify([
  'neo-attention', 'ask.idle', 'ask', 'stalled', at, step,
  'Ask: stalled (stalled)\nThis ask has nothing in progress. Add the next todo, or settle it.',
]));
const settleTurn = () => service!.events.publish('session.updated', {
  sessionId: root,
  processingState: { status: 'idle' },
});
const deliverRound = async () => {
  const daemon = app!;
  const jobQueue = daemon.jobQueue;
  const deliver = createMailboxDeliveryHandler({
    db: daemon.db.getDatabase(),
    jobQueue,
    sdkMessageRepo: daemon.db.getSDKMessageRepo(),
    getSession: async (id) => daemon.db.getSession(id),
    isSessionArchived: () => false,
  });
  Date.now = realNow;
  try {
    for (const job of jobQueue.dequeue('mailbox', 20))
      jobQueue.complete(job.id, (await deliver(job)) ?? undefined, job.claimToken);
  } finally {
    Date.now = proofNow;
  }
};
const told = (queue: 'mailbox' | 'neo_notes') => (app!.db.getDatabase().prepare("SELECT payload FROM job_queue WHERE queue=? ORDER BY created_at, rowid").all(queue) as { payload: string }[]).map((row) => JSON.parse(row.payload) as { to: { sessionId: string }; messageUuid: string; message: { message: { content: string } } }).filter((input) => input.message.message.content.includes('Matter: '));
const deliveredRounds = () => app!.db.getSDKMessageRepo().getUserMessagesByStatus(root, 'enqueued').messages
  .filter((message) => JSON.stringify(message).includes('Matter: stalled (stalled)'));
const check = (name: string, digests: number, idleAsks = ['stalled'], rounds = 0) => {
  const rows = { digests: told('neo_notes'), wakes: told('mailbox') };
  (evidence.checks as unknown[]).push({ name, clock, rows });
  assert.equal(rows.digests.length, digests, name);
  assert.equal(rows.wakes.length, rounds, name);
  for (const input of [...rows.digests, ...rows.wakes]) assert.equal(input.to.sessionId, root);
  for (const input of rows.digests) assert(idleAsks.some((id) => input.message.message.content === `Matter: ${id} (${id})\n${idle}`), name);
};
try {
  await open();
  app!.db.getDatabase().prepare('INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)').run(root, 'Synthetic coordinator', 'general', join(run, 'workspace'), new Date(at).toISOString(), new Date(at).toISOString(), 'active', JSON.stringify({ queryMode: 'manual' }), '{}');
  service!.repo.reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  for (const id of ['stalled', 'settled', 'question', 'blocked', 'failed']) {
    const ask = service!.todos.openMatter({ id, sessionId: root, projectId: null, originMessageId: null, title: id, request: 'Synthetic work', createdAt: at });
    if (id === 'settled') service!.todos.settleMatter(ask, 'done', 'Settled', at);
    if (id === 'question') service!.todos.askQuestion('q', id, { text: 'Choose', kind: 'yesno', options: null, multiple: false, noLabel: 'No', yesLabel: 'Yes', confirm: null, document: null, replyTo: [], todoId: null, artifacts: [] }, at);
    if (id === 'blocked') service!.todos.updateTodo(service!.todos.addTodo('blocked-step', id, { title: 'Step', doneWhen: 'Done', check: null, instruction: null, named: null }, at), { state: 'blocked', blockedBy: 'needs-human', blockedReason: 'Needs a decision' }, at);
    if (id === 'failed') service!.todos.updateTodo(service!.todos.addTodo('failed-step', id, { title: 'Step', doneWhen: 'Done', check: null, instruction: null, named: null }, at), { state: 'blocked', blockedBy: 'failure', blockedReason: 'Synthetic failure' }, at);
  }
  clock = at + 2 * hour - 1;
  await refresh(); check('before threshold', 0);
  clock++;
  await Promise.all([refresh(), refresh()]); check('one held line at threshold', 1);
  await settleTurn();
  check('settlement leaves the notice held', 1);
  await deliverRound();
  assert.equal(deliveredRounds().length, 0, 'no idle-matter round in Neo’s inbox on early settlement');
  clock += roundDelay;
  await settleTurn();
  await deliverRound();
  assert.equal(deliveredRounds().length, 1, 'one idle-matter round in Neo’s inbox at the deadline');
  check('one round at the deadline', 1, ['stalled'], 1);
  await close();
  await open();
  await refresh(); check('restart tells nothing again', 1, ['stalled'], 1);
  clock = at + 6 * hour;
  await refresh(); check('no repeat at four hours', 1, ['stalled'], 1);
  clock = at + 24 * hour - 1;
  await refresh(); check('no early repeat', 1, ['stalled'], 1);
  clock++;
  await refresh(); check('one repeat held after a day', 2, ['stalled'], 1);
  await settleTurn(); check('settlement leaves the repeat held', 2, ['stalled'], 1);
  clock += roundDelay;
  await settleTurn();
  await deliverRound();
  check('second round at its deadline', 2, ['stalled'], 2);
  clock = at + 72 * hour;
  await refresh(); check('no repeat after the last rung', 2, ['stalled'], 2);
  const history = deliveredRounds();
  assert.equal(history.length, 2);
  assert(history.every((message) => JSON.stringify(message).includes('## P3')));
  evidence.delivered = history;
  const delivered = told('neo_notes').map((input) => input.messageUuid).sort();
  assert.deepEqual(delivered, [legacyIdleUuid(0), legacyIdleUuid(1)].sort());
  evidence.legacyIdleIdsMatched = delivered.length;
  clock = at + 30 * 24 * hour;
  evidence.cleaned = (await createCleanupHandler(app!.db.getJobQueueRepo())({} as never)).deletedJobs;
  check('queue cleanup removes the delivered lines', 0);
  await refresh(); check('a cleaned-up line is not told again', 0);
  service!.todos.openMatter({ id: 'finished', sessionId: root, projectId: null, originMessageId: null, title: 'finished', request: 'Synthetic work', createdAt: clock });
  service!.todos.updateTodo(service!.todos.addTodo('finished-step', 'finished', { title: 'Step', doneWhen: 'Done', check: null, instruction: null, named: null }, clock), { state: 'done' }, clock);
  await Promise.all([refresh(), refresh()]); check('a finished ask has no standalone wake', 0);
  const goals = new SessionGoalRepository(app!.db.getDatabase());
  const goal = goals.create(root, { title: 'Synthetic goal' }, clock);
  for (const id of ['goal-finished', 'goal-empty']) service!.todos.openMatter({ id, goalId: goal.id, sessionId: root, projectId: null, originMessageId: null, title: id, request: 'Synthetic work', createdAt: clock });
  service!.todos.updateTodo(service!.todos.addTodo('goal-step', 'goal-finished', { title: 'Step', doneWhen: 'Done', check: null, instruction: null, named: null }, clock), { state: 'done' }, clock);
  clock += 2 * hour;
  await refresh(); check('asks of an active goal are not told', 0);
  goals.update(goals.get(goal.id)!, { status: 'paused' }, clock);
  await refresh(); check('asks of a paused goal are not told', 0);
  goals.update(goals.get(goal.id)!, { status: 'completed' }, clock);
  await refresh();
  await settleTurn();
  check('the idle ask of a completed goal joins the due round', 1, ['goal-empty'], 1);
  evidence.askColumns = (app!.db.getDatabase().prepare('PRAGMA table_info(neo_matters)').all() as { name: string }[]).map((column) => column.name);
  assert(!(evidence.askColumns as string[]).includes('stalled_wake_at'));
  evidence.passed = true;
} catch (error) {
  evidence.error = String(error);
  throw error;
} finally {
  await close();
  Date.now = realNow;
  evidence.resourcesClosed = true;
  writeFileSync(join(run, 'evidence/result.json'), JSON.stringify(evidence, null, 2));
}
