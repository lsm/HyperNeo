import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import type { MessageHub } from '@hyperneo/shared';
import { InternalEventBus } from '../../../../src/lib/internal-event-bus.ts';
import { createMailboxDeliveryHandler } from '../../../../src/lib/mailbox/delivery.ts';
import { createCleanupHandler } from '../../../../src/lib/job-handlers/cleanup.handler.ts';
import type { Job } from '../../../../src/storage/repositories/job-queue-repository.ts';
import { SessionGoalRepository } from '../../../../src/storage/repositories/session-goal-repository.ts';
import { createNeoService } from '../../helpers/neo-service.ts';
import type { SessionManager } from '../../../../src/lib/session/session-manager.ts';
import { createTestDb } from '../../../helpers/database.ts';

const hour = 3_600_000;
let clock: number;
let db: Awaited<ReturnType<typeof createTestDb>>;
let service: ReturnType<typeof createNeoService>;
let now: ReturnType<typeof spyOn>;
const note = 'This matter has nothing in progress. Add the next todo, or settle it.';
const root = 'neo-root';
function session(id: string, at = clock) {
  db.getDatabase()
    .prepare(
      'INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)'
    )
    .run(
      id,
      'Synthetic',
      'general',
      '/synthetic',
      new Date(at).toISOString(),
      new Date(at).toISOString(),
      'active',
      '{}',
      '{}'
    );
}
beforeEach(async () => {
  db = await createTestDb();
  service = createNeoService(
    db,
    {} as SessionManager,
    { event: mock(() => {}) } as unknown as MessageHub,
    new InternalEventBus()
  );
  spyOn(service.todoRunner, 'refresh').mockResolvedValue(undefined);
  spyOn(service.sessionWatcher, 'watchSessions').mockResolvedValue(undefined);
  clock = 10 * hour;
  now = spyOn(Date, 'now').mockImplementation(() => clock);
  session(root);
  service.repo.reserveBinding({ sessionId: root, projectId: null, kind: 'neo' });
});
afterEach(async () => {
  await service.dispose();
  now.mockRestore();
  db.close();
});
function ask(id: string, at = clock - 2 * hour, sessionId = root) {
  return service.todos.openMatter({
    id,
    sessionId,
    projectId: null,
    originMessageId: null,
    title: id,
    request: 'Synthetic work',
    createdAt: at,
  });
}
function todo(askId: string, state: 'todo' | 'doing' | 'blocked' | 'done' | 'removed') {
  const item = service.todos.addTodo(
    'todo-' + askId,
    askId,
    { title: 'Step', doneWhen: 'Done', check: null, instruction: null, named: null },
    clock - 2 * hour
  );
  service.todos.updateTodo(item, { state }, clock - 2 * hour);
}
const told = (queue: 'mailbox' | 'neo_notes') =>
  (
    db
      .getDatabase()
      .prepare(
        "SELECT json_extract(payload, '$.message.message.content') AS text FROM job_queue WHERE queue = ? AND json_extract(payload, '$.to.sessionId') = ?"
      )
      .all(queue, root) as { text: string | null }[]
  )
    .map((row) => String(row.text))
    .filter((text) => text.startsWith('Matter: '))
    .sort();
const mailed = () =>
  (
    db
      .getDatabase()
      .prepare(
        "SELECT json_extract(payload, '$.message.message.content') AS text FROM job_queue WHERE queue = 'mailbox'"
      )
      .all() as { text: string | null }[]
  ).map((row) => String(row.text));
const wakes = () => told('mailbox');
const digests = () => told('neo_notes');
const idle = (id: string) => `Matter: ${id} (${id})\n${note}`;
const failTell = (times: number) => {
  const entry = service as unknown as { attention(...args: unknown[]): Promise<unknown> };
  const tell = entry.attention;
  let left = times;
  return spyOn(entry, 'attention').mockImplementation(async (...args) => {
    if (left-- > 0) throw new Error('Synthetic unavailable');
    return tell(...args);
  });
};

const deliverRound = async () => {
  clock += 10 * 60_000;
  await service.events.publish('session.updated', {
    sessionId: root,
    processingState: { status: 'idle' },
  });
  const jobQueue = db.getJobQueueRepo();
  const deliver = createMailboxDeliveryHandler({
    db: db.getDatabase(),
    jobQueue,
    sdkMessageRepo: db.getSDKMessageRepo(),
    getSession: async (id) => db.getSession(id),
    isSessionArchived: () => false,
  });
  for (const job of jobQueue.dequeue('mailbox', 20))
    jobQueue.complete(job.id, (await deliver(job)) ?? undefined, job.claimToken);
};

test('only the idle ask contributes a digest line', async () => {
  ask('empty');
  ask('recent', clock - 2 * hour + 1);
  for (const state of ['todo', 'doing', 'blocked', 'done'] as const) {
    ask(state);
    todo(state, state);
  }
  ask('question');
  service.todos.askQuestion(
    'question',
    'question',
    {
      text: 'Choose',
      kind: 'yesno',
      options: null,
      multiple: false,
      noLabel: 'No',
      yesLabel: 'Yes',
      confirm: null,
      document: null,
      replyTo: [],
      todoId: null,
      artifacts: [],
    },
    clock - 2 * hour
  );
  const closed = ask('closed');
  service.todos.settleMatter(closed, 'done', 'Settled', clock - 2 * hour);
  await service.refreshDriverWork();
  await service.refreshDriverWork();
  expect(digests()).toEqual([idle('empty')]);
  expect(wakes()).toEqual([]);
});

test.each(['active', 'paused'] as const)(
  'an ask whose goal is %s is not told as finished or idle until the goal ends',
  async (status) => {
    const goals = new SessionGoalRepository(db.getDatabase());
    const goal = goals.create(root, { title: 'Synthetic goal' }, clock);
    if (status === 'paused') goals.update(goal, { status }, clock);
    for (const id of ['goal-finished', 'goal-empty'])
      service.todos.openMatter({
        id,
        goalId: goal.id,
        sessionId: root,
        projectId: null,
        originMessageId: null,
        title: id,
        request: 'Synthetic work',
        createdAt: clock - 2 * hour,
      });
    todo('goal-finished', 'done');
    ask('plain-finished');
    todo('plain-finished', 'done');
    await service.refreshDriverWork();
    await service.sweepPacks();
    expect(mailed()).toHaveLength(1);
    expect(mailed()[0]).toContain('Ask "plain-finished"');
    expect(mailed()[0]).not.toContain('Ask "goal-finished"');
    expect(digests()).toEqual([]);
    goals.update(goals.get(goal.id)!, { status: 'completed' }, clock);
    await service.refreshDriverWork();
    await service.sweepPacks();
    expect(mailed()).toHaveLength(2);
    expect(mailed()[1]).toContain('Ask "goal-finished"');
    expect(mailed()[1]).not.toContain('- Ask "plain-finished"');
    expect(digests()).toEqual([idle('goal-empty')]);
    clock += 40 * 60_000;
    await service.sweepPacks();
    expect(mailed()).toHaveLength(3);
    expect(mailed()[2]).toContain('- Ask "plain-finished"');
    expect(mailed()[2]).toContain('- Ask "goal-finished"');
  }
);

test('an unfinished ask still waits two hours', async () => {
  ask('removed', clock);
  todo('removed', 'doing');
  service.todos.updateTodo(service.todos.getTodo('todo-removed')!, { state: 'removed' }, clock);
  ask('empty-recent', clock);
  await service.refreshDriverWork();
  expect([...wakes(), ...digests()]).toEqual([]);
  clock += 2 * hour;
  await service.refreshDriverWork();
  expect(wakes()).toEqual([]);
  expect(digests()).toEqual([idle('empty-recent'), idle('removed')]);
});

test('an ask with a failed todo is the todo’s own step, not an idle ask', async () => {
  ask('failed', clock);
  const item = service.todos.addTodo(
    'todo-failed',
    'failed',
    {
      title: 'Step',
      doneWhen: 'Done',
      check: null,
      instruction: 'Do it.',
      named: null,
      approvedAt: clock,
    },
    clock
  );
  service.todos.updateTodo(
    item,
    { state: 'blocked', blockedBy: 'failure', blockedReason: 'No network' },
    clock
  );
  clock += 2 * hour;
  await service.sweepPacks();
  await service.refreshDriverWork();
  expect(digests()).toEqual([]);
  expect(mailed().filter((text) => text.includes('(todo-failed): it failed'))).toHaveLength(1);
});

test('an idle ask is told again after a card is answered, with no todo change', async () => {
  ask('quiet', clock - 2 * hour);
  todo('quiet', 'removed');
  await service.refreshDriverWork();
  clock += 24 * hour;
  await service.refreshDriverWork();
  clock += 24 * hour;
  await service.refreshDriverWork();
  expect(digests()).toEqual([idle('quiet'), idle('quiet')]);
  const card = service.todos.askQuestion(
    'card',
    'quiet',
    {
      text: 'Choose',
      kind: 'yesno',
      options: null,
      multiple: false,
      noLabel: 'No',
      yesLabel: 'Yes',
      confirm: null,
      document: null,
      replyTo: [],
      todoId: null,
      artifacts: [],
    },
    clock
  );
  service.todos.answerQuestion(card, true as never, 'button', clock);
  clock += 2 * hour - 1;
  await service.refreshDriverWork();
  expect(digests()).toHaveLength(2);
  clock += 1;
  await service.refreshDriverWork();
  expect(digests()).toEqual([idle('quiet'), idle('quiet'), idle('quiet')]);
});

test('an idle ask whose reminder was read settles once the card answer is read, with no second reminder', async () => {
  ask('quiet', clock - 2 * hour);
  todo('quiet', 'removed');
  await service.refreshDriverWork();
  await deliverRound();
  const raw = db.getDatabase();
  let turn = 0;
  const row = (kind: 'user' | 'result', uuid?: string) =>
    raw
      .prepare(`INSERT INTO sdk_messages
        (seq, id, session_id, message_type, sdk_message, timestamp, sdk_uuid, consumed_seq,
         is_terminal, send_status)
        VALUES ((SELECT COALESCE(MAX(seq), 0) + 1 FROM sdk_messages), ?, ?, ?, ?, ?, ?, ?, ?, 'consumed')`)
      .run(
        `turn-${++turn}`,
        root,
        kind,
        JSON.stringify({ type: kind }),
        new Date(clock).toISOString(),
        uuid ?? `turn-${turn}`,
        10 + turn,
        kind === 'result' ? 1 : 0
      );
  expect(
    raw
      .prepare(`UPDATE sdk_messages SET consumed_seq = 10, send_status = 'consumed'
        WHERE session_id = ? AND message_type = 'user' AND sdk_message LIKE '%Matter: quiet (quiet)%'`)
      .run(root).changes
  ).toBe(1);
  const card = service.todos.askQuestion(
    'card',
    'quiet',
    {
      text: 'Choose',
      kind: 'yesno',
      options: null,
      multiple: false,
      noLabel: 'No',
      yesLabel: 'Yes',
      confirm: null,
      document: null,
      replyTo: [],
      todoId: null,
      artifacts: [],
    },
    clock
  );
  row('result');
  await service.refreshDriverWork();
  expect(service.todos.getMatter('quiet')?.status).toBe('open');
  clock += hour;
  service.todos.answerQuestion(card, true as never, 'button', clock);
  await service.refreshDriverWork();
  expect(service.todos.getMatter('quiet')?.status).toBe('open');
  row('user', 'neo-question:card');
  row('result');
  await service.refreshDriverWork();
  expect(service.todos.getMatter('quiet')?.status).toBe('dropped');
  expect(digests()).toEqual([idle('quiet')]);
});

test('a parent with an open child is not finished', async () => {
  ask('parent', clock);
  todo('parent', 'done');
  service.todos.updateTodo(service.todos.getTodo('todo-parent')!, { state: 'done' }, clock);
  service.todos.openMatter({
    id: 'child',
    sessionId: root,
    projectId: null,
    originMessageId: null,
    title: 'child',
    request: 'Synthetic work',
    createdAt: clock,
    parentId: 'parent',
  });
  await service.refreshDriverWork();
  expect([...wakes(), ...digests()]).toEqual([]);
});

test('an idle ask is told once, once more after a day, and concurrent refreshes send once', async () => {
  ask('empty');
  await Promise.all([service.refreshDriverWork(), service.refreshDriverWork()]);
  expect(digests()).toHaveLength(1);
  clock += 4 * hour;
  await service.refreshDriverWork();
  expect(digests()).toHaveLength(1);
  clock += 18 * hour - 1;
  await service.refreshDriverWork();
  expect(digests()).toHaveLength(1);
  clock++;
  await service.refreshDriverWork();
  expect(digests()).toHaveLength(2);
  clock += 48 * hour;
  await service.refreshDriverWork();
  expect(digests()).toEqual([idle('empty'), idle('empty')]);
  expect(wakes()).toEqual([]);
});

test('a tell that failed is made again on the next refresh', async () => {
  ask('empty');
  const tell = failTell(1);
  await service.refreshDriverWork();
  expect(digests()).toEqual([]);
  clock += 60_000;
  await service.refreshDriverWork();
  await service.refreshDriverWork();
  expect(tell).toHaveBeenCalledTimes(3);
  expect(digests()).toEqual([idle('empty')]);
});

test('new todo activity restarts the inactivity clock before a later note', async () => {
  ask('active');
  await service.refreshDriverWork();
  expect(digests()).toHaveLength(1);
  clock += 4 * hour;
  const step = service.todos.addTodo(
    'next',
    'active',
    { title: 'Next', doneWhen: 'Done', check: null, instruction: null, named: null },
    clock
  );
  await service.refreshDriverWork();
  expect(digests()).toHaveLength(1);
  service.todos.updateTodo(step, { state: 'removed' }, clock);
  clock += 2 * hour - 1;
  await service.refreshDriverWork();
  expect(digests()).toHaveLength(1);
  clock++;
  await service.refreshDriverWork();
  expect(digests()).toHaveLength(2);
});

test('one failed tell does not block other asks or session watching', async () => {
  ask('first');
  ask('second');
  failTell(1);
  await service.refreshDriverWork();
  expect(digests()).toHaveLength(1);
  expect(service.sessionWatcher.watchSessions).toHaveBeenCalledTimes(1);
  clock += 60_000;
  await service.refreshDriverWork();
  expect(digests()).toEqual([idle('first'), idle('second')]);
});

test('asks whose own session is deleted or archived are not told', async () => {
  ask('live');
  for (const id of ['deleted', 'archived']) {
    session('recipient-' + id);
    ask(id, clock - 2 * hour, 'recipient-' + id);
  }
  db.getDatabase().prepare('DELETE FROM sessions WHERE id = ?').run('recipient-deleted');
  db.getDatabase()
    .prepare("UPDATE sessions SET status = 'archived' WHERE id = ?")
    .run('recipient-archived');
  await service.refreshDriverWork();
  expect(digests()).toEqual([idle('live')]);
});

test('a stalled-ask query failure never suppresses the independent session watcher', async () => {
  ask('live');
  spyOn(service.todos, 'listStalledMatters').mockImplementation(() => {
    throw new Error('Synthetic query fault');
  });
  await service.refreshDriverWork();
  expect(service.sessionWatcher.watchSessions).toHaveBeenCalledTimes(1);
});

test('a watcher failure never suppresses the stalled-ask note', async () => {
  ask('live');
  spyOn(service.sessionWatcher, 'watchSessions').mockRejectedValue(
    new Error('Synthetic watcher fault')
  );
  await service.refreshDriverWork();
  expect(digests()).toEqual([idle('live')]);
});

test('an idle ask is not delivered a third time once its queue rows are cleaned up', async () => {
  ask('empty');
  const delivered = () =>
    (
      db
        .getDatabase()
        .prepare(
          "SELECT sdk_message AS body FROM sdk_messages WHERE session_id = ? AND message_type = 'user'"
        )
        .all(root) as { body: string }[]
    ).filter((row) => row.body.includes('Matter: empty (empty)')).length;
  const refreshAndDeliver = async () => {
    await service.refreshDriverWork();
    await deliverRound();
  };
  await refreshAndDeliver();
  expect(delivered()).toBe(1);
  clock += 22 * hour;
  await refreshAndDeliver();
  expect(delivered()).toBe(2);
  clock += 8 * 24 * hour;
  const cleaned = await createCleanupHandler(db.getJobQueueRepo())({} as Job);
  expect(cleaned.deletedJobs).toBeGreaterThanOrEqual(2);
  expect(digests()).toEqual([]);
  await refreshAndDeliver();
  expect(digests()).toEqual([]);
  expect(delivered()).toBe(2);
});
