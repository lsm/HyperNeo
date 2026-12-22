import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createCleanupHandler } from '../../../../src/lib/job-handlers/cleanup.handler.ts';
import { createMailboxEntry } from '../../../../src/lib/mailbox/entry.ts';
import {
  type Job,
  JobQueueRepository,
} from '../../../../src/storage/repositories/job-queue-repository.ts';
import { NeoWakeQueueRepository } from '../../../../src/storage/repositories/neo-wake-queue-repository.ts';
import type { DbOp } from '../../../../src/storage/db-gateway/db-op.ts';
import { DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { DB_OPS } from '../../../../src/storage/db-gateway/db-ops.ts';
import { choiceCard } from '../../../../src/lib/neo/human-card.ts';
import { neoLegacyFinishedAskUuids } from '../../../../src/lib/neo/stalled-asks.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { SessionGoalRepository } from '../../../../src/storage/repositories/session-goal-repository.ts';
import {
  neoMatterSettlementWrites,
  neoMatterTodosVersion,
} from '../../../../src/storage/repositories/neo-matter-settlement.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { Database } from '../../../../src/storage/sqlite-compat.ts';

describe('Auto-settle after a consumed stalled-ask turn', () => {
  let db: Database, store: NeoAskTodoRepository, gateway: DbGateway, changes: string[];
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db, () => {});
    createTables(db);
    store = new NeoAskTodoRepository(db);
    gateway = new DbGateway(':memory:', db);
    changes = [];
    gateway.onChanges = (events) => {
      changes.push(...events.map((event) => event.table));
    };
    db.prepare(`INSERT INTO sessions
      (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata)
      VALUES ('neo','Synthetic','general','/synthetic','2026-01-01','2026-01-01','active','{}','{}')`).run();
    store.openMatter({
      id: 'ask',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'Work',
      request: 'Keep work',
      createdAt: 1,
    });
  });
  afterEach(async () => {
    await gateway.close();
    db.close();
  });

  let seq = 0;
  const sdk = (
    kind: 'user' | 'result',
    uuid: string,
    consumedSeq: number | null,
    sendStatus = 'consumed',
    recoveryIntercepted = 0,
    recoveryBillingTerminal = 0,
    session = 'neo'
  ) => {
    seq += 1;
    db.prepare(`INSERT INTO sdk_messages
      (seq, id, session_id, message_type, sdk_message, timestamp, sdk_uuid, consumed_seq,
       is_terminal, send_status, recovery_intercepted, recovery_billing_terminal)
      VALUES (?, ?, ?, ?, ?, '2026-01-01', ?, ?, ?, ?, ?, ?)`).run(
      seq,
      `m${seq}`,
      session,
      kind,
      JSON.stringify({ type: kind }),
      uuid,
      consumedSeq,
      kind === 'result' ? 1 : 0,
      sendStatus,
      recoveryIntercepted,
      recoveryBillingTerminal
    );
  };
  const wakeUuid = (askId: string, which = 0) => {
    const row = db
      .prepare(`SELECT title, (SELECT MAX(updated_at) FROM neo_todos WHERE matter_id = neo_matters.id)
        AS since FROM neo_matters WHERE id = ?`)
      .get(askId) as { title: string; since: number | null } | undefined;
    return neoLegacyFinishedAskUuids({
      id: askId,
      title: row?.title ?? askId,
      since: row?.since ?? 1,
    })[which]!;
  };
  const queue = () => new NeoWakeQueueRepository(db);
  const held = (messageUuid: string, sessionId = 'neo', askId = 'ask') =>
    queue().holdOnce(
      createMailboxEntry({
        to: { kind: 'session', sessionId },
        origin: `session:${sessionId}`,
        messageUuid,
        message: {
          type: 'user',
          parent_tool_use_id: null,
          message: { content: 'reminder' },
          inputKind: 'system',
        },
      }),
      `ask.idle:${askId}`
    );
  const deliverLegacyBatch = (sessionId: string, batchUuid: string) => {
    const receipts = db.prepare('UPDATE message_send_receipts SET receipt = ? WHERE key = ?');
    const rows = db
      .prepare(`UPDATE job_queue SET status = 'completed', completed_at = ?,
        payload = json_set(payload, '$.neoBatchUuid', ?)
      WHERE queue = 'neo_notes' AND status = 'pending'
        AND json_extract(payload, '$.to.sessionId') = ?
      RETURNING json_extract(payload, '$.neoReceipt') AS receipt`)
      .all(Date.now(), batchUuid, sessionId) as { receipt: string }[];
    for (const { receipt } of rows) receipts.run(JSON.stringify(batchUuid), receipt);
  };
  const wakeNote = (askId: string, batch?: string) => {
    held(`idle-${askId}`, 'neo', askId);
    if (batch) deliverLegacyBatch('neo', batch);
  };
  const consumedWake = (askId: string, turnEnds = true) => {
    wakeNote(askId, `batch-${askId}`);
    sdk('user', `batch-${askId}`, 10);
    if (turnEnds) sdk('result', `result-${askId}`, 11);
  };
  const add = (id: string, state: string, extra: { reason?: string | null } = {}) => {
    store.addTodo(
      id,
      'ask',
      { title: `Step ${id}`, doneWhen: `Done ${id}`, check: null, instruction: null, named: null },
      1
    );
    db.prepare('UPDATE neo_todos SET state = ?, reason = ? WHERE id = ?').run(
      state,
      extra.reason ?? null,
      id
    );
  };
  const sweep = async () => {
    const ids = await gateway.run(
      DB_OPS.get('neo.turnedMatterSettleReads') as DbOp<Record<string, never>, string[]>,
      {}
    );
    return gateway.run(
      DB_OPS.get('neo.turnedMatterSettles') as DbOp<{ now: number; ids: string[] }, string[]>,
      { now: 100, ids }
    );
  };
  const touchMatter = (ms: number) =>
    db.prepare('UPDATE neo_matters SET updated_at = ? WHERE id = ?').run(ms, 'ask');

  test('finishing a step keeps its matter available until the goal ends', async () => {
    const goals = new SessionGoalRepository(db);
    const goal = goals.create('neo', { title: 'Finish migration' }, 2);
    store.linkMatterGoal('ask', goal.id, 3);
    add('first', 'done');
    consumedWake('ask');
    expect(await sweep()).toEqual([]);
    expect(store.getMatter('ask')?.status).toBe('open');
    const paused = goals.update(goal, { status: 'paused' }, 4);
    expect(await sweep()).toEqual([]);
    goals.update(paused, { status: 'completed' }, 5);
    expect(await sweep()).toEqual(['ask']);
    expect(store.getMatter('ask')?.status).toBe('done');
  });

  test('manual settlement rechecks the goal at commit time', async () => {
    const goals = new SessionGoalRepository(db);
    const goal = goals.create('neo', { title: 'Finish migration' }, 2);
    store.linkMatterGoal('ask', goal.id, 3);
    const settle = (status: 'done' | 'dropped') =>
      gateway.call(
        neoMatterSettlementWrites,
        'settle',
        {
          matterId: 'ask',
          status,
          outcome: 'One page migrated',
        },
        6
      );
    expect(await settle('done')).toMatchObject({
      ok: false,
      reason: expect.stringContaining('goal_outstanding'),
    });
    const paused = goals.update(goal, { status: 'paused' }, 4);
    expect(await settle('dropped')).toMatchObject({
      ok: false,
      reason: expect.stringContaining('goal_outstanding'),
    });
    expect(store.getMatter('ask')?.status).toBe('open');
    goals.update(paused, { status: 'archived' }, 5);
    expect(await settle('dropped')).toMatchObject({ ok: true, matter: { status: 'dropped' } });
  });

  test('settles done with Neo’s written outcome once the wake turn ends', async () => {
    add('first', 'done');
    add('second', 'removed', { reason: 'Superseded' });
    store.focusMatter(
      'ask',
      {
        adapter: 'hyperneo',
        id: 'discussion',
        name: 'Discussion',
        label: 'Discussion',
        provider: 'Anthropic',
        link: '/session/discussion',
      },
      2
    );
    const matter = store.getMatter('ask')!;
    const receipt = await store.saveFocusedOutcome(matter, 'Shipped the work', 3);
    expect(receipt?.ask.outcome).toBe('Shipped the work');
    consumedWake('ask');
    expect(await sweep()).toEqual(['ask']);
    expect(store.getMatter('ask')).toMatchObject({ status: 'done', outcome: 'Shipped the work' });
    expect(changes).toEqual(['neo_matters']);
  });

  test('skips an ask whose todos changed after the caller checked them', async () => {
    add('design', 'done');
    add('build', 'done');
    sdk('user', wakeUuid('ask'), 10);
    sdk('result', 'first-result', 11);
    const write = DB_OPS.get('neo.turnedMatterSettles') as DbOp<
      { now: number; ids: string[]; versions?: Record<string, string> },
      string[]
    >;
    const checked = { ask: neoMatterTodosVersion(store.listTodos('ask')) };
    store.updateTodo(store.getTodo('build')!, { state: 'removed', reason: 'Not needed' }, 5);
    expect(await gateway.run(write, { now: 100, ids: ['ask'], versions: checked })).toEqual([]);
    expect(store.getMatter('ask')?.status).toBe('open');
    const fresh = { ask: neoMatterTodosVersion(store.listTodos('ask')) };
    expect(await gateway.run(write, { now: 100, ids: ['ask'], versions: fresh })).toEqual([]);
    sdk('user', wakeUuid('ask'), 12);
    sdk('result', 'second-result', 13);
    expect(await gateway.run(write, { now: 100, ids: ['ask'], versions: fresh })).toEqual(['ask']);
  });

  test('a request ask the sweep settles tells its sender each final state once; a lone request tells nothing more', async () => {
    const replies = () =>
      (
        db.prepare("SELECT payload FROM job_queue WHERE queue = 'neo.request.reply'").all() as {
          payload: string;
        }[]
      ).map((row) => JSON.parse(row.payload));
    add('request', 'done');
    db.prepare(
      `UPDATE neo_todos SET named = '{"requestFrom":"stranger"}' WHERE id = 'request'`
    ).run();
    add('label', 'done', { reason: 'Labelled' });
    add('review', 'removed', { reason: 'Already reviewed' });
    consumedWake('ask');
    expect(await sweep()).toEqual(['ask']);
    expect(replies()).toEqual([
      {
        todoId: 'request',
        key: 'neo-request-settled:ask',
        to: 'stranger',
        from: 'neo',
        text: 'Your request "Step request" is finished:\n"Step label" (label) done: Labelled\n"Step review" (review) removed: Already reviewed',
      },
    ]);
    await sweep();
    expect(replies()).toHaveLength(1);
    store.openMatter({
      id: 'lone',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'Lone',
      request: 'Lone request',
      createdAt: 1,
    });
    store.addTodo(
      'lone-request',
      'lone',
      {
        title: 'Lone',
        doneWhen: 'Neo replied',
        check: null,
        instruction: null,
        named: { requestFrom: 'stranger' },
      },
      1
    );
    db.prepare(`UPDATE neo_todos SET state = 'done' WHERE id = 'lone-request'`).run();
    consumedWake('lone');
    expect(await sweep()).toEqual(['lone']);
    expect(replies()).toHaveLength(1);
  });

  test('generates the outcome from the step list when Neo wrote none', async () => {
    add('alpha', 'done');
    add('gamma', 'removed', { reason: 'Superseded' });
    add('delta', 'removed', { reason: 'Failed' });
    consumedWake('ask');
    await sweep();
    const ask = store.getMatter('ask')!;
    expect(ask.status).toBe('done');
    expect(ask.outcome).toContain('Step alpha');
    expect(ask.outcome).toContain('Step gamma');
    expect(ask.outcome).toContain('Step delta');
  });

  test('drops the ask when no step finished', async () => {
    add('gone', 'removed', { reason: 'No longer needed' });
    add('broken', 'removed', { reason: 'Failed' });
    consumedWake('ask');
    await sweep();
    expect(store.getMatter('ask')).toMatchObject({ status: 'dropped' });
    expect(store.getMatter('ask')!.outcome).toContain('Step gone');
    expect(store.getMatter('ask')!.outcome).toContain('Step broken');
  });

  test('leaves an ask that never had a todo open', async () => {
    consumedWake('ask');
    expect(await sweep()).toEqual([]);
    expect(store.getMatter('ask')).toMatchObject({ status: 'open' });
  });

  test.each(['todo', 'doing', 'blocked'] as const)(
    'leaves an ask with a live %s todo open',
    async (state) => {
      add('live', state);
      consumedWake('ask');
      expect(await sweep()).toEqual([]);
      expect(store.getMatter('ask')).toMatchObject({ status: 'open' });
      expect(changes).toEqual([]);
    }
  );

  test('leaves an ask with an open card alone', async () => {
    add('finished', 'done');
    store.askQuestion(
      'card',
      'ask',
      {
        kind: 'yesno',
        text: 'Go?',
        options: null,
        multiple: false,
        yesLabel: null,
        noLabel: null,
        confirm: null,
        document: null,
        replyTo: [],
        todoId: null,
        artifacts: [],
      },
      2
    );
    consumedWake('ask');
    expect(await sweep()).toEqual([]);
    expect(store.getMatter('ask')).toMatchObject({ status: 'open' });
    expect(changes).toEqual([]);
  });

  for (const hold of [false, true])
    test(`an unanswered ${hold ? 'holding' : 'advisory'} settings question ${hold ? 'keeps the ask open' : 'does not keep the ask open'}`, async () => {
      add('finished', 'done');
      store.askQuestion(
        'settings',
        'ask',
        {
          ...choiceCard('Choose one of these settings?', ['One', 'Two', 'Keep current settings']),
          todos: [],
        },
        2
      );
      const value = {
        pack: 'coding',
        scope: { kind: 'repo', key: 'synthetic/repo' },
        key: 'k',
        value: 1,
      };
      const alternatives = [[value], [{ ...value, value: 2 }]];
      db.prepare(
        'INSERT INTO neo_pack_preference_proposals (question_id, request_id, values_json, question_text) VALUES (?, ?, ?, ?)'
      ).run(
        'settings',
        'synthetic-request',
        JSON.stringify(hold ? { alternatives } : { alternatives, hold: false }),
        'Choose one of these settings?'
      );
      expect(store.listStalledMatters(null, false, 'finished').map(({ id }) => id)).toEqual(
        hold ? [] : ['ask']
      );
      sdk('user', wakeUuid('ask'), 10);
      sdk('result', 'wake-result', 11);
      expect(await sweep()).toEqual(hold ? [] : ['ask']);
      expect(store.getMatter('ask')?.status).toBe(hold ? 'open' : 'done');
    });

  test('a card answered after the wake turn settles the ask once the turn that reads the answer ends', async () => {
    add('finished', 'done');
    sdk('user', wakeUuid('ask'), 20);
    sdk('result', 'wake-result', 21);
    const answeredAt = new Date('2026-01-02').getTime();
    const card = store.askQuestion(
      'card',
      'ask',
      {
        kind: 'yesno',
        text: 'Go?',
        options: null,
        multiple: false,
        yesLabel: null,
        noLabel: null,
        confirm: null,
        document: null,
        replyTo: [],
        todoId: null,
        artifacts: [],
      },
      answeredAt - 1
    );
    store.answerQuestion(card, true as never, 'button', answeredAt);
    expect(await sweep()).toEqual([]);
    expect(store.getMatter('ask')).toMatchObject({ status: 'open' });
    sdk('user', 'neo-question:card', 30);
    expect(await sweep()).toEqual([]);
    sdk('result', 'answer-result', 31);
    db.prepare(`UPDATE sdk_messages SET timestamp = '2026-01-03T00:00:00.000Z'
      WHERE sdk_uuid IN ('neo-question:card', 'answer-result')`).run();
    expect(await sweep()).toEqual(['ask']);
  });

  test('an undelivered or unconsumed wake does not settle the ask', async () => {
    add('finished', 'done');
    wakeNote('ask');
    expect(await sweep()).toEqual([]);
    wakeNote('ask', 'unconsumed-batch');
    sdk('user', 'unconsumed-batch', null, 'enqueued');
    expect(await sweep()).toEqual([]);
    expect(store.getMatter('ask')).toMatchObject({ status: 'open' });
  });

  test('a wake consumed mid-turn does not settle until the turn ends', async () => {
    add('finished', 'done');
    consumedWake('ask', false);
    expect(await sweep()).toEqual([]);
    expect(store.getMatter('ask')).toMatchObject({ status: 'open' });
    sdk('result', 'result-ask', 11);
    expect(await sweep()).toEqual(['ask']);
    expect(store.getMatter('ask')).toMatchObject({ status: 'done' });
  });

  test('a limit result intercepted for recovery does not end the turn', async () => {
    add('finished', 'done');
    consumedWake('ask', false);
    sdk('result', 'limited', 11, 'consumed', 1, 0);
    expect(await sweep()).toEqual([]);
    expect(store.getMatter('ask')).toMatchObject({ status: 'open' });
    sdk('result', 'recovered', 12);
    expect(await sweep()).toEqual(['ask']);
  });

  test('a persisted legacy wake settles the matter once its turn ends', async () => {
    add('finished', 'done');
    sdk('user', 'd8529b2c-b19d-8013-8755-95b645b3d9d2', 20);
    sdk('result', 'direct-result', 21);
    expect(await sweep()).toEqual(['ask']);
  });

  test('the repeat of the finished wake also counts once its turn ends', async () => {
    add('finished', 'done');
    sdk('user', wakeUuid('ask', 1), 20);
    sdk('result', 'direct-result', 21);
    expect(await sweep()).toEqual(['ask']);
  });

  test('a digest read before the last todo change does not settle the ask', async () => {
    add('removed', 'removed', { reason: 'Not needed' });
    consumedWake('ask');
    db.prepare('UPDATE neo_todos SET updated_at = ? WHERE matter_id = ?').run(
      new Date('2026-01-02').getTime(),
      'ask'
    );
    sdk('user', 'later-turn', 30);
    sdk('result', 'later-result', 31);
    db.prepare(`UPDATE sdk_messages SET timestamp = '2026-01-03T00:00:00.000Z'
      WHERE sdk_uuid IN ('later-turn', 'later-result')`).run();
    expect(await sweep()).toEqual([]);
  });

  test('a wake told before the last todo change does not settle the ask', async () => {
    add('finished', 'done');
    const earlier = wakeUuid('ask');
    db.prepare('UPDATE neo_todos SET updated_at = 2 WHERE matter_id = ?').run('ask');
    sdk('user', earlier, 20);
    sdk('result', 'direct-result', 21);
    expect(await sweep()).toEqual([]);
  });

  const session = (id: string) =>
    db
      .prepare(`INSERT INTO sessions
      (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata)
      VALUES (?,'Neo','general','/synthetic','2026-01-01','2026-01-01','active','{}','{}')`)
      .run(id);
  const coordinator = () => {
    session('coordinator');
    db.prepare(
      "INSERT INTO neo_session_bindings (session_id, concern_id, kind) VALUES ('coordinator', NULL, 'neo')"
    ).run();
  };

  test('a wake read in Neo’s session settles an ask recorded on another session', async () => {
    coordinator();
    add('finished', 'done');
    sdk('user', wakeUuid('ask'), 20, 'consumed', 0, 0, 'coordinator');
    sdk('result', 'coordinator-result', 21, 'consumed', 0, 0, 'coordinator');
    expect(await sweep()).toEqual(['ask']);
  });

  test('a digest read in the session it was held for settles the ask', async () => {
    coordinator();
    session('earlier');
    add('removed', 'removed', { reason: 'Not needed' });
    held('idle-first', 'earlier');
    deliverLegacyBatch('earlier', 'earlier-batch');
    sdk('user', 'earlier-batch', 20, 'consumed', 0, 0, 'earlier');
    sdk('result', 'earlier-result', 21, 'consumed', 0, 0, 'earlier');
    expect(await sweep()).toEqual(['ask']);
  });

  test('a digest read before the queue cleanup settles the ask once its child settles', async () => {
    add('removed', 'removed', { reason: 'Not needed' });
    held('idle-first');
    deliverLegacyBatch('neo', 'digest-batch');
    sdk('user', 'digest-batch', 10);
    sdk('result', 'digest-result', 11);
    store.openMatter({
      id: 'child',
      parentId: 'ask',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'Child',
      request: 'Child work',
      createdAt: 2,
    });
    expect(await sweep()).toEqual([]);
    const later = Date.now() + 8 * 24 * 3_600_000;
    const now = spyOn(Date, 'now').mockReturnValue(later);
    const cleaned = await createCleanupHandler(new JobQueueRepository(db))({} as Job);
    now.mockRestore();
    expect(cleaned.deletedJobs).toBe(1);
    store.settleMatter(store.getMatter('child')!, 'done', 'Child done', 3);
    expect(await sweep()).toEqual(['ask']);
  });

  test('a reminder still being read in Neo’s session keeps the ask open', async () => {
    coordinator();
    session('earlier');
    add('removed', 'removed', { reason: 'Not needed' });
    held('idle-first', 'earlier');
    deliverLegacyBatch('earlier', 'earlier-batch');
    sdk('user', 'earlier-batch', 20, 'consumed', 0, 0, 'earlier');
    sdk('result', 'earlier-result', 21, 'consumed', 0, 0, 'earlier');
    held('idle-repeat', 'coordinator');
    deliverLegacyBatch('coordinator', 'repeat-batch');
    sdk('user', 'repeat-batch', 30, 'consumed', 0, 0, 'coordinator');
    expect(await sweep()).toEqual([]);
    expect(store.getMatter('ask')).toMatchObject({ status: 'open' });
    sdk('result', 'repeat-result', 31, 'consumed', 0, 0, 'coordinator');
    expect(await sweep()).toEqual(['ask']);
  });

  test('a card answer still being read in the ask’s own session keeps the ask open', async () => {
    coordinator();
    add('finished', 'done');
    sdk('user', wakeUuid('ask'), 20, 'consumed', 0, 0, 'coordinator');
    sdk('result', 'reminder-result', 21, 'consumed', 0, 0, 'coordinator');
    const answeredAt = new Date('2026-01-02').getTime();
    const card = store.askQuestion(
      'card',
      'ask',
      {
        kind: 'yesno',
        text: 'Go?',
        options: null,
        multiple: false,
        yesLabel: null,
        noLabel: null,
        confirm: null,
        document: null,
        replyTo: [],
        todoId: null,
        artifacts: [],
      },
      answeredAt - 1
    );
    store.answerQuestion(card, true as never, 'button', answeredAt);
    sdk('user', 'neo-question:card', 30);
    sdk('user', 'unrelated', 40, 'consumed', 0, 0, 'coordinator');
    sdk('result', 'unrelated-result', 41, 'consumed', 0, 0, 'coordinator');
    const later = db.prepare(`UPDATE sdk_messages SET timestamp = '2026-01-03T00:00:00.000Z'
      WHERE sdk_uuid = ?`);
    for (const uuid of ['neo-question:card', 'unrelated', 'unrelated-result']) later.run(uuid);
    const reads = DB_OPS.get('neo.turnedMatterSettleReads') as DbOp<
      Record<string, never>,
      string[]
    >;
    const write = DB_OPS.get('neo.turnedMatterSettles') as DbOp<
      { now: number; ids: string[] },
      string[]
    >;
    expect(await gateway.run(reads, {})).toEqual([]);
    expect(await gateway.run(write, { now: 100, ids: ['ask'] })).toEqual([]);
    expect(store.getMatter('ask')).toMatchObject({ status: 'open' });
    sdk('result', 'answer-result', 31);
    later.run('answer-result');
    expect(await sweep()).toEqual(['ask']);
  });

  test.each([
    ['a button answer', 'button', undefined, 'neo-question:card'],
    ['a relayed answer', 'chat', { viaName: 'Sam' }, 'neo-relay-answer:card'],
  ] as const)('%s Neo has not read yet keeps the ask open', async (_name, by, provenance, note) => {
    coordinator();
    add('finished', 'done');
    sdk('user', 'old-turn', 1);
    sdk('result', 'old-result', 2);
    sdk('user', wakeUuid('ask'), 20, 'consumed', 0, 0, 'coordinator');
    sdk('result', 'reminder-result', 21, 'consumed', 0, 0, 'coordinator');
    const answeredAt = new Date('2026-01-02').getTime();
    const card = store.askQuestion(
      'card',
      'ask',
      {
        kind: 'yesno',
        text: 'Go?',
        options: null,
        multiple: false,
        yesLabel: null,
        noLabel: null,
        confirm: null,
        document: null,
        replyTo: [],
        todoId: null,
        artifacts: [],
      },
      answeredAt - 1
    );
    store.answerQuestion(card, true as never, by, answeredAt, undefined, provenance as never);
    sdk('user', 'unrelated', 40, 'consumed', 0, 0, 'coordinator');
    sdk('result', 'unrelated-result', 41, 'consumed', 0, 0, 'coordinator');
    const later = db.prepare(`UPDATE sdk_messages SET timestamp = '2026-01-03T00:00:00.000Z'
      WHERE sdk_uuid = ?`);
    for (const uuid of ['unrelated', 'unrelated-result']) later.run(uuid);
    const reads = DB_OPS.get('neo.turnedMatterSettleReads') as DbOp<
      Record<string, never>,
      string[]
    >;
    const write = DB_OPS.get('neo.turnedMatterSettles') as DbOp<
      { now: number; ids: string[] },
      string[]
    >;
    const open = async () => {
      expect(await gateway.run(reads, {})).toEqual([]);
      expect(await gateway.run(write, { now: 100, ids: ['ask'] })).toEqual([]);
      expect(store.getMatter('ask')).toMatchObject({ status: 'open' });
    };
    await open();
    sdk('user', note, null, 'enqueued');
    later.run(note);
    await open();
    db.prepare(`UPDATE sdk_messages SET consumed_seq = 30, send_status = 'consumed'
      WHERE sdk_uuid = ?`).run(note);
    await open();
    sdk('result', 'answer-result', 31);
    later.run('answer-result');
    expect(await sweep()).toEqual(['ask']);
  });

  test('a Neo-recorded reply lets its ask settle without a relayed-answer note', async () => {
    coordinator();
    add('finished', 'done');
    consumedWake('ask');
    const card = store.askQuestion(
      'reply',
      'ask',
      {
        kind: 'reply',
        text: 'Where?',
        options: null,
        multiple: false,
        yesLabel: null,
        noLabel: null,
      },
      2
    );
    store.answerQuestion(card, 'Staging', 'chat', 3, undefined, {
      words: 'Staging',
      via: 'neo-chat',
      viaName: 'Neo',
      where: 'message',
      when: new Date(3).toISOString(),
      at: 3,
    });
    expect(await sweep()).toEqual(['ask']);
    expect(store.getMatter('ask')).toMatchObject({ status: 'done' });
  });

  test('an unfinished turn in Neo’s session keeps the ask open', async () => {
    coordinator();
    add('finished', 'done');
    sdk('user', wakeUuid('ask'), 20, 'consumed', 0, 0, 'coordinator');
    expect(await sweep()).toEqual([]);
  });

  test('a wake for another ask does not settle this one', async () => {
    add('finished', 'done');
    consumedWake('other-ask');
    expect(await sweep()).toEqual([]);
    expect(store.getMatter('ask')).toMatchObject({ status: 'open' });
  });

  test('a change after the wake turn ended keeps the ask open', async () => {
    add('finished', 'done');
    consumedWake('ask');
    touchMatter(new Date('2026-01-02').getTime());
    expect(await sweep()).toEqual([]);
    expect(store.getMatter('ask')).toMatchObject({ status: 'open' });
  });

  test('a newer consumed input with no terminal result keeps the ask open', async () => {
    add('finished', 'done');
    consumedWake('ask');
    sdk('user', 'new-turn', 30);
    expect(await sweep()).toEqual([]);
    expect(store.getMatter('ask')).toMatchObject({ status: 'open' });
    sdk('result', 'new-turn-result', 31);
    expect(await sweep()).toEqual(['ask']);
    expect(store.getMatter('ask')).toMatchObject({ status: 'done' });
  });

  test('an open child ask keeps the parent open', async () => {
    add('finished', 'done');
    consumedWake('ask');
    store.openMatter({
      id: 'child',
      parentId: 'ask',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'Child',
      request: 'Child work',
      createdAt: 2,
    });
    expect(await sweep()).toEqual([]);
    expect(store.getMatter('ask')).toMatchObject({ status: 'open' });
    store.settleMatter(store.getMatter('child')!, 'done', 'Child done', 3);
    expect(await sweep()).toEqual(['ask']);
  });

  test('a settled ask is left alone', async () => {
    add('finished', 'done');
    consumedWake('ask');
    store.settleMatter(store.getMatter('ask')!, 'dropped', 'Earlier', 4);
    expect(await sweep()).toEqual([]);
    expect(store.getMatter('ask')).toMatchObject({ status: 'dropped', outcome: 'Earlier' });
  });

  test('the sweep stays under 250 ms at live scale', async () => {
    db.prepare(`INSERT INTO sessions
      (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata)
      VALUES ('big','Big','general','/big','2026-01-01','2026-01-01','active','{}','{}')`).run();
    const asks: string[] = [];
    db.transaction(() => {
      for (let i = 0; i < 32; i += 1) {
        const id = `bulk-${i}`;
        asks.push(id);
        store.openMatter({
          id,
          projectId: null,
          sessionId: 'big',
          originMessageId: null,
          title: id,
          request: 'Bulk work',
          createdAt: 1,
        });
        store.addTodo(
          `done-${id}`,
          id,
          { title: `Step ${id}`, doneWhen: 'Done', check: null, instruction: null, named: null },
          1
        );
        db.prepare(`UPDATE neo_todos SET state = 'done' WHERE id = ?`).run(`done-${id}`);
      }
    })();
    const insert = db.prepare(`INSERT INTO sdk_messages
      (seq, id, session_id, message_type, sdk_message, timestamp, sdk_uuid, consumed_seq,
       is_terminal, send_status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const bulkSdk = (kind: 'user' | 'result', uuid: string, consumedSeq: number | null) =>
      insert.run(
        (seq += 1),
        `m${seq}`,
        'big',
        kind,
        JSON.stringify({ type: kind }),
        new Date(Date.UTC(2026, 0, 2) + seq).toISOString(),
        uuid,
        consumedSeq,
        kind === 'result' ? 1 : 0,
        'consumed'
      );
    for (let i = 0; i < 1946; i += 1) held(`bulk-note-${i}`, 'big', asks[i % asks.length]!);
    deliverLegacyBatch('big', 'bulk-batch');
    db.transaction(() => {
      for (let i = 0; i < 86_710; i += 1)
        bulkSdk(i % 2 ? 'result' : 'user', `bulk-msg-${i}`, i + 1);
      for (const id of asks) {
        bulkSdk('user', wakeUuid(id), 87_000);
        bulkSdk('result', `bulk-result-${id}`, 87_001);
      }
    })();
    db.exec('DROP INDEX idx_sdk_messages_session_consumed');
    db.exec('ANALYZE');
    db.exec(`CREATE INDEX idx_sdk_messages_session_consumed
      ON sdk_messages(session_id, consumed_seq)`);
    const started = performance.now();
    const settled = await sweep();
    const elapsed = performance.now() - started;
    expect(settled).toEqual(asks);
    expect(elapsed).toBeLessThan(250);
  }, 30_000);
});
