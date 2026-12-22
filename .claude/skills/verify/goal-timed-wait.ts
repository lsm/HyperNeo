import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { GoalRoundRepository } from '../../../packages/daemon/src/storage/repositories/goal-round-repository.ts';
import { GoalStepRepository } from '../../../packages/daemon/src/storage/repositories/goal-step-repository.ts';
import { JobQueueRepository } from '../../../packages/daemon/src/storage/repositories/job-queue-repository.ts';
import { SessionGoalRepository } from '../../../packages/daemon/src/storage/repositories/session-goal-repository.ts';
import { type GoalSummary, MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
for (const name of ['data', 'bin', 'evidence']) mkdirSync(join(run, name), { recursive: true });
copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin/gh'));
process.env.PATH = `${join(run, 'bin')}:${process.env.PATH}`;

const evidence: Record<string, unknown> = {};
const hub = new MessageHub({ defaultSessionId: 'global' });
let transport: WebSocketClientTransport | undefined;
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;

async function observe<T>(read: () => Promise<T | undefined>, label: string): Promise<T> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await setTimeout(100);
  }
  throw new Error(`Timed out observing ${label}`);
}

try {
  const daemon = await createDaemonApp({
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
  app = daemon;
  assert.notEqual(daemon.server.port, 8399);
  transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${daemon.server.port}/ws`,
    autoReconnect: false,
    createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
  });
  hub.registerTransport(transport);
  await transport.initialize();
  const call = <T>(name: string, input: unknown = {}) =>
    hub.request<T>('operation.invoke', { name, input });
  const { sessionId: ownerSessionId } = await call<{ sessionId: string }>('neo.open');
  assert(ownerSessionId);
  const db = daemon.db.getDatabase();
  const rounds = new GoalRoundRepository(db);
  const steps = new GoalStepRepository(db);
  const jobs = new JobQueueRepository(db);
  const goals = new SessionGoalRepository(db);
  const planner = { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' };
  const wake = (goalId: string) =>
    jobs.listJobs({ queue: 'goal.wake' }).find((job) => job.payload.goalId === goalId);
  const state = (goalId: string) =>
    call<{
      place: string | null;
      rounds: { id: string; startedAt: number; waitUntil: number | null }[];
    }>('goal.state.get', { goalId });
  async function fixture(title: string) {
    const { id: goalId, revision } = goals.create(
      ownerSessionId,
      { title, doneTest: 'Five weekly users' },
      Date.now()
    );
    const sessionId = await daemon.sessionManager.createSession({ title: `Round for ${title}` });
    const roundId = `round-${goalId}`;
    db.transaction(() => {
      db.prepare('UPDATE neo_goals SET planner = ? WHERE id = ?').run(
        JSON.stringify(planner),
        goalId
      );
      db.prepare(
        `INSERT INTO goal_rounds (id, goal_id, number, session_id, started_at, observed_revision, event_cursor)
         SELECT ?, ?, 1, ?, ?, ?, COALESCE(MAX(seq), 0) FROM goal_events WHERE goal_id = ?`
      ).run(roundId, goalId, sessionId, Date.now(), revision, goalId);
    })();
    const wait = async (until?: number) => {
      const result = await invokeOperation(
        daemon.sessionManager.getOperationRegistry(),
        'goal.round.wait',
        {
          roundId,
          revision,
          note: 'Three weekly users.',
          summary: 'Three weekly users.',
          reason: 'The weekly count updates later.',
          measure: { observed: 'Three weekly users.', verdict: 'near', from: [1] },
          ...(until === undefined ? {} : { until }),
        },
        { source: 'mcp', sessionId, ...daemon.sessionManager.resolveCallerScope(sessionId) }
      );
      assert.equal(result.kind, 'completed', JSON.stringify(result));
      return (result as { value: { accepted: boolean; reason?: string } }).value;
    };
    return { goalId, roundId, wait };
  }

  const early = await fixture('An edit wakes a timed wait');
  const idle = await early.wait();
  assert.match(idle.reason ?? '', /^nothing_open:/);
  const invalid = await early.wait(Date.now() + 31 * 86_400_000);
  assert.match(invalid.reason ?? '', /^bad_until:/);
  const tomorrow = Date.now() + 86_400_000;
  assert((await early.wait(tomorrow)).accepted);
  assert(await rounds.end(early.roundId, 'early-end', null, Date.now()));
  const reading = async () => {
    const goal = goals.get(early.goalId)!;
    const snapshot = await call<{ summary: GoalSummary; rounds: { measure: unknown; observedRevision: number }[] }>(
      'goal.state.get', { goalId: goal.id }
    );
    const { reading, next } = snapshot.summary;
    return { next, revision: goal.revision, observedRevision: snapshot.rounds.find(r => r.measure)?.observedRevision, reading };
  };
  const saved = await reading();
  evidence.saved = saved;
  assert.equal(saved.next.kind, 'waiting_time');
  if (saved.next.kind === 'waiting_time') assert.equal(saved.next.until, tomorrow);
  assert.equal(saved.reading?.observed, 'Three weekly users.', JSON.stringify(saved));
  const parked = await state(early.goalId);
  assert.equal(parked.place, 'wait');
  assert.equal(parked.rounds.length, 1);
  assert.equal(parked.rounds[0]?.waitUntil, tomorrow);
  assert.equal(wake(early.goalId)?.runAt, tomorrow);
  assert.equal(wake(early.goalId)?.status, 'pending');
  const edited = await call<{ accepted: boolean }>('goal.session.update', {
    ownerSessionId,
    goalId: early.goalId,
    summary: 'A new count was published.',
  });
  assert(edited.accepted, JSON.stringify(edited));
  const changed = await reading();
  evidence.changed = changed;
  assert.equal(changed.reading, null);
  const earlyRound = await observe(async () => {
    const current = await state(early.goalId);
    return current.rounds.length === 2 ? current.rounds[0] : undefined;
  }, 'round after edit');
  assert(earlyRound.startedAt < tomorrow);
  assert.equal(wake(early.goalId)?.status, 'pending');
  evidence.early = { idle, invalid, parked, earlyRound, wake: wake(early.goalId) };

  const clock = await fixture('The deadline wakes a timed wait');
  const reopen = await fixture('A reopened step holds instead');
  const paused = await fixture('Pausing stops the timed wait');
  const step = await steps.create({
    id: 'weekly-step',
    goalId: reopen.goalId,
    roundId: null,
    title: 'Read the weekly count',
    doneWhen: 'Read the current count',
    instruction: 'Check the count.',
    plan: false,
    createdAt: Date.now(),
  });
  assert(step);
  const report = (input: unknown) => call<{ accepted: boolean }>('goal.step.report', input);
  assert(
    (
      await report({
        stepId: step.id,
        revision: 1,
        working: false,
        note: '',
        outcome: 'done',
        handoff: 'Three users.',
      })
    ).accepted
  );
  db.prepare(`UPDATE goal_rounds SET event_cursor =
    (SELECT MAX(seq) FROM goal_events WHERE goal_id = ?) WHERE id = ?`).run(
    reopen.goalId,
    reopen.roundId
  );
  const deadline = Date.now() + 5_000;
  for (const goal of [clock, reopen, paused]) {
    assert((await goal.wait(deadline)).accepted);
    assert(await rounds.end(goal.roundId, `${goal.roundId}-end`, null, Date.now()));
    assert.equal((await state(goal.goalId)).place, 'wait');
  }
  const pause = await call<{ accepted: boolean }>('goal.session.update', {
    ownerSessionId,
    goalId: paused.goalId,
    status: 'paused',
  });
  assert(pause.accepted, JSON.stringify(pause));
  assert(
    (await report({ stepId: step.id, revision: 2, working: true, note: 'Reopened.' })).accepted
  );
  assert(Date.now() < deadline, 'fixture must reopen before the deadline');
  for (const goal of [clock, reopen, paused]) {
    await observe(async () => {
      const job = wake(goal.goalId);
      return job?.status === 'completed' ? job : undefined;
    }, 'the one-shot wake job');
  }
  const due = await state(clock.goalId);
  assert.equal(due.rounds.length, 2);
  assert(due.rounds[0]!.startedAt >= deadline, 'round started before its deadline');
  const held = await state(reopen.goalId);
  assert.equal(held.rounds.length, 1);
  assert.equal(held.place, 'wait');
  const inactive = await state(paused.goalId);
  assert.equal(inactive.rounds.length, 1);
  assert.equal(inactive.place, null);
  evidence.deadline = {
    deadline,
    due,
    held,
    inactive,
    clockWake: wake(clock.goalId),
    stepWake: wake(reopen.goalId),
    pausedWake: wake(paused.goalId),
  };
  console.log(
    'PASS: an edit woke one goal early, one deadline started one round, one reopened step kept its goal waiting, and one paused goal stayed inactive.'
  );
} finally {
  writeFileSync(join(run, 'evidence/goal-timed-wait.json'), JSON.stringify(evidence, null, 2));
  await transport?.close();
  await app?.cleanup();
}
