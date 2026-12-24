import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createMailboxEntry } from '../../../../src/lib/mailbox/entry.ts';
import { type NeoCloneRecord, planNeoRound } from '../../../../src/lib/neo/attention/round-plan.ts';
import { createNeoHelperReportOperation } from '../../../../src/lib/neo/helper-report-operation.ts';
import { createNeoMatterGuard, helperHolder } from '../../../../src/lib/neo/matter-guard.ts';
import { createNeoMatterHolds } from '../../../../src/lib/neo/matter-holds.ts';
import type { OperationCaller } from '../../../../src/lib/operations/registry.ts';
import { DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { neoHelperSaid } from '../../../../src/storage/repositories/neo-attention-round-read.ts';
import { neoAttentionCommitRound } from '../../../../src/storage/repositories/neo-attention-round-write.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../../src/storage/repositories/neo-repository.ts';
import {
  NeoWakeQueueRepository,
  readHeldNeoNotes,
} from '../../../../src/storage/repositories/neo-wake-queue-repository.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

const NEO = 'neo:main';
const HELPER = 'neo:clone:one';
const neo: OperationCaller = { source: 'mcp', role: 'neo', sessionId: NEO };
const helper: OperationCaller = { ...neo, cloneSessionId: HELPER };
const image = {
  type: 'image' as const,
  source: { type: 'base64' as const, media_type: 'image/png' as const, data: 'aW1hZ2U=' },
};
const todos: Record<string, { title: string; askId: string }> = {
  retry: { title: 'Fix login retry', askId: 'login' },
  copy: { title: 'Fix login copy', askId: 'login' },
  chart: { title: 'Pick a chart library', askId: 'charts' },
  other: { title: 'Not handed out', askId: 'login' },
  stall: { title: 'Ship the release', askId: 'release' },
  step: { title: 'Write the notes', askId: 'release' },
};

describe('neo.helper.report', () => {
  let db: Database;
  let gateway: DbGateway;
  let holds: ReturnType<typeof createNeoMatterHolds>;
  let given: NeoCloneRecord | undefined;
  let operation: ReturnType<typeof createNeoHelperReportOperation>;

  function hold(todoId: string) {
    const entry = createMailboxEntry({
      to: { kind: 'session', sessionId: NEO },
      origin: 'neo.attention',
      messageUuid: `note-${todoId}`,
      message: {
        type: 'user',
        parent_tool_use_id: null,
        message: { content: [{ type: 'text', text: `Original about ${todoId}` }, image] },
      },
    });
    new NeoWakeQueueRepository(db).holdOnce(entry, `todo.stalled:${todoId}`, {
      kind: 'todo.stalled',
      subject: { type: 'todo', id: todoId },
      since: 1,
      level: 3,
      cardWaitProgress: false,
      latestOnly: false,
      repeats: true,
    });
  }

  beforeEach(() => {
    db = new Database(':memory:');
    createTables(db);
    runMigrations(db, () => {});
    gateway = new DbGateway(':memory:', db);
    holds = createNeoMatterHolds();
    holds.give(HELPER, ['login', 'charts']);
    for (const id of ['retry', 'copy', 'chart']) hold(id);
    const rows = readHeldNeoNotes(db, NEO);
    given = {
      consume: rows.map(({ id, version }) => ({ id, version })),
      told: rows.map(({ kind, subject, since }) => ({ kind, subject, since, times: 2, toldAt: 5 })),
    };
    operation = createNeoHelperReportOperation({
      admit: (caller) => ({ value: caller }),
      given: (sessionId) => (sessionId === HELPER ? given : undefined),
      todo: (id) => todos[id] ?? null,
      runDbOp: gateway.run.bind(gateway),
      holds,
    });
  });

  afterEach(async () => {
    await gateway.close();
    db.close();
  });

  const report = (todoId: string, outcome: string, sentence: string, caller = helper) =>
    operation.execute({ todoId, outcome, sentence }, caller);
  const waiting = () => readHeldNeoNotes(db, NEO);
  const waitingFor = (todoId: string) => waiting().filter(({ subject }) => subject.id === todoId);
  const told = () =>
    (db.prepare('SELECT id FROM neo_turn_told').all() as { id: string }[]).map(({ id }) => id);
  const nextRound = () =>
    planNeoRound(
      waiting()
        .filter(({ kind }) => kind === 'helper.report')
        .map((row) => ({ ...row, covered: true })),
      [],
      [],
      { busy: false, settled: true },
      Date.now() + 10 * 60_000
    ).message;

  test('a handled item closes and leaves Neo one sentence that does not wake it', async () => {
    expect(await report('retry', 'handled', 'I sent the worker back.')).toEqual({ ok: true });
    expect(waitingFor('retry')).toMatchObject([
      { level: 4, text: 'Helper: "Fix login retry": I sent the worker back.' },
    ]);
    expect(waitingFor('copy')).toMatchObject([{ kind: 'todo.stalled' }]);
    expect(told()).toEqual(['retry']);
    expect(nextRound()).toBeNull();
  });

  test('an item that needs Neo brings its whole original, even when its todo has an open card', async () => {
    await report('retry', 'handled', 'I sent the worker back.');
    await report('chart', 'needs_neo', 'The worker wants a choice between two.');
    const round = nextRound();
    expect(round?.text).toMatch(
      /## P2[\s\S]*Helper, for you to decide: "Pick a chart library": The worker wants a choice between two\.\s+Original: Original about chart[\s\S]*## P4[\s\S]*Helper: "Fix login retry": I sent the worker back\./
    );
    expect(round?.content).toContainEqual(image);
    expect(waitingFor('chart')).toHaveLength(1);
  });

  test('items the round found by scanning are reported like any other', async () => {
    const scanned = [
      { kind: 'todo.stalled', subject: { type: 'todo', id: 'stall' } },
      { kind: 'neo.turn_list', subject: { type: 'step', id: 'step' } },
    ].map((item) => ({ ...item, since: 1, ladder: [2], covered: false, chore: true }));
    const now = 10 * 3_600_000;
    const plan = planNeoRound(
      [],
      scanned.map((item) => ({
        ...item,
        text: `Scanned ${item.subject.id}`,
        matterId: 'release',
      })),
      scanned.map(({ kind, subject, since }) => ({ kind, subject, since, times: 1, toldAt: 1 })),
      { busy: false, settled: true },
      now,
      { running: false, held: new Set(), free: () => true }
    );
    const committed = await gateway.run(neoAttentionCommitRound, {
      sessionId: NEO,
      now,
      deliveryMode: 'defer',
      plan,
    });
    if (committed.kind === 'stale') throw new Error('The round was not committed');
    given = { told: plan.clone?.told ?? [], consume: committed.handed ?? [] };
    holds.give(HELPER, ['release']);
    expect(await report('stall', 'handled', 'The worker runs again.')).toEqual({ ok: true });
    expect(holds.withHelper()).toContain('release');
    expect(await report('step', 'needs_neo', 'It has no target.')).toEqual({ ok: true });
    expect(holds.withHelper()).not.toContain('release');
    expect(waitingFor('stall').map(({ text }) => text)).toEqual([
      'Helper: "Ship the release": The worker runs again.',
    ]);
    expect(waitingFor('step').map(({ text }) => text)).toEqual([
      'Helper, for you to decide: "Write the notes": It has no target. Original: Scanned step',
    ]);
    expect(told().sort()).toEqual(['stall', 'step']);
  });

  test('reading a matter shows Neo the helper sentences it has not received yet', async () => {
    const store = new NeoAskTodoRepository(db);
    for (const id of new Set(Object.values(todos).map(({ askId }) => askId)))
      store.openMatter({
        id,
        projectId: null,
        sessionId: NEO,
        originMessageId: null,
        title: id,
        request: id,
        createdAt: 1,
      });
    for (const [id, { title, askId }] of Object.entries(todos))
      store.addTodo(
        id,
        askId,
        { title, doneWhen: 'x', check: null, instruction: null, named: null },
        1
      );
    const read = (matterId: string, caller = neo) =>
      helperHolder(holds, matterId, caller, () => gateway.run(neoHelperSaid, matterId));
    await report('chart', 'handled', 'A chart was picked.');
    await report('retry', 'handled', 'I sent the worker back.');
    expect(await read('login')).not.toHaveProperty('helperSaid');
    new NeoRepository(db).reserveBinding({ sessionId: NEO, kind: 'neo', projectId: null });
    expect(await read('login')).toMatchObject({
      helperSaid: ['Helper: "Fix login retry": I sent the worker back.'],
    });
    expect(await read('login', helper)).toEqual({});
    expect(await read('release')).not.toHaveProperty('helperSaid');
    db.prepare("UPDATE job_queue SET status = 'completed' WHERE id = ?").run(
      waitingFor('retry')[0]!.version.jobId
    );
    expect(await read('login')).not.toHaveProperty('helperSaid');
  });

  test('a matter is free once every item of it has ended', async () => {
    await report('retry', 'handled', 'Done.');
    expect(holds.withHelper()).toEqual(new Set(['login', 'charts']));
    await report('copy', 'needs_neo', 'Two texts conflict.');
    expect(holds.withHelper()).toEqual(new Set(['charts']));
  });

  test('the sentence still reaches Neo after Neo took the matter back and got the item', async () => {
    const guard = createNeoMatterGuard(holds, {
      todo: async (id) => todos[id]?.askId,
      question: async () => null,
      input: async () => null,
      worker: async () => null,
    });
    holds.name(['charts'], false);
    db.prepare("UPDATE job_queue SET status = 'completed' WHERE id = ?").run(
      waitingFor('chart')[0]!.version.jobId
    );
    const input = { todoId: 'chart', outcome: 'needs_neo', sentence: 'It needs a choice.' };
    expect(await guard(operation, input, helper, () => operation.execute(input, helper))).toEqual({
      value: { ok: true },
    });
    expect(waitingFor('chart').map(({ text }) => text)).toEqual([
      'Helper, for you to decide: "Pick a chart library": It needs a choice.',
    ]);
    expect(holds.holder('charts')).toMatchObject({ by: 'neo' });
  });

  test('refuses a second report, an item it was not given, Neo itself and a helper that ended', async () => {
    await report('retry', 'handled', 'First.');
    const before = waiting();
    const refusal = (reason: string) => ({ ok: false, reason: expect.stringContaining(reason) });
    expect(await report('retry', 'needs_neo', 'Second.')).toEqual(refusal('already_reported'));
    expect(await report('other', 'handled', 'Mine?')).toEqual(refusal('not_given'));
    expect(await report('missing', 'handled', 'Mine?')).toEqual(refusal('not_given'));
    expect(await report('copy', 'handled', 'Mine?', neo)).toEqual(refusal('helper_only'));
    given = undefined;
    expect(await report('copy', 'handled', 'Late.')).toEqual(refusal('helper_only'));
    expect(waiting()).toEqual(before);
  });

  test('a report that cannot be stored leaves its item waiting', async () => {
    db.exec(`CREATE TRIGGER refuse_report BEFORE INSERT ON job_queue
      WHEN json_extract(NEW.payload, '$.neoAttention.kind') = 'helper.report'
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    await expect(report('retry', 'handled', 'Done.')).rejects.toThrow('disk full');
    expect(waitingFor('retry')).toMatchObject([{ kind: 'todo.stalled' }]);
    expect(told()).toEqual([]);
    expect(holds.withHelper()).toContain('login');
  });
});
