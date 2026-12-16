import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../../../../src/storage/sqlite-compat.ts';
import { createTables, runMigrations } from '../../../../src/storage/schema/index.ts';
import { bindGateway, DbGateway } from '../../../../src/storage/db-gateway/db-gateway.ts';
import { NeoAskTodoRepository } from '../../../../src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../../src/storage/repositories/neo-todo-session-repository.ts';
import { CodingTodoPrRepository } from '../../../../src/lib/neo/packs/coding/todo-prs.ts';

test('todo worker reads preserve lists, recovery and PR windows; live writes commit before reply', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'neo-todo-gateway-'));
  const path = join(dir, 'synthetic.db');
  const db = new Database(path);
  const gateway = new DbGateway(path, db);
  try {
    db.exec('PRAGMA journal_mode=WAL');
    runMigrations(db, () => {});
    createTables(db);
    bindGateway(db, gateway);
    const todos = new NeoAskTodoRepository(db);
    const sessions = new NeoTodoSessionRepository(db);
    const prs = new CodingTodoPrRepository(db);
    todos.openMatter({
      id: 'a',
      projectId: null,
      sessionId: 'neo',
      originMessageId: null,
      title: 'Synthetic ask',
      request: '',
      createdAt: 1,
    });
    const ref = { adapter: 'hyperneo' as const, id: 'synthetic' };
    for (let i = 0; i < 3; i++) {
      const id = `t${i}`;
      todos.addTodo(
        id,
        'a',
        { title: id, doneWhen: 'Observed', instruction: null, named: null, check: null },
        1
      );
      db.prepare("UPDATE neo_todos SET state = 'doing', started_at = ? WHERE id = ?").run(i, id);
      sessions.bind(id, ref, i);
    }
    db.exec("UPDATE neo_todo_sessions SET ref = NULL WHERE todo_id = 't2'");
    const expected = {
      recovery: sessions.unrecordedStarts(),
      awaiting: sessions.awaitingReports(),
    };
    expect(await sessions.read('unrecordedStarts')).toEqual(expected.recovery);
    expect(await sessions.read('awaitingReports')).toEqual(expected.awaiting);
    expect(
      await sessions.write(
        'recordLive',
        't0',
        'running',
        '/session/synthetic',
        'https://example.com/synthetic'
      )
    ).toBe(true);
    expect(sessions.readLiveStatus('t0')).toBe('running');
    expect(
      await sessions.write(
        'recordLive',
        't0',
        'running',
        '/session/synthetic',
        'https://example.com/synthetic'
      )
    ).toBe(false);
    expect(await sessions.write('recordLive', 't0', 'done', undefined)).toBe(true);
    expect(sessions.readLinks('t0')).toMatchObject({
      link: '/session/synthetic',
      remoteLink: null,
    });
    sessions.recordNeedsYouSince('t0', 900);
    expect(
      await sessions.write(
        'recordProgress',
        't0',
        ref,
        7,
        { kind: 'completed', value: { ok: true, value: { status: 'running', lastActivityAt: 7 } } },
        8
      )
    ).toBe(true);
    expect(sessions.readStartedAt('t0')).toBe(7);
    expect(sessions.readNeedsYouSince('t0')).toBeNull();
    expect(sessions.readCardCheck('t0')).toEqual({ checkedAt: 8, unchecked: false });
    expect(
      await sessions.write(
        'recordProgress',
        't0',
        ref,
        null,
        { kind: 'failed', code: 'execution_failed', message: 'offline' },
        9
      )
    ).toBe(false);
    expect(sessions.readLiveStatus('t0')).toBe('running');
    expect(sessions.readCardCheck('t0')).toEqual({ checkedAt: 9, unchecked: true });
    const claims = await Promise.all([
      sessions.write('claimNeedsYou', 't0', 10),
      sessions.write('claimNeedsYou', 't0', 11),
    ]);
    expect(claims.filter(Boolean)).toEqual([todos.getTodo('t0')]);
    expect(sessions.readNeedsYouSince('t0')).toBe(10);
    for (const [state, blockedBy, eligible] of [
      ['blocked', 'worker', true],
      ['blocked', 'question', false],
      ['blocked', 'human', false],
      ['done', null, false],
      ['failed', null, false],
      ['removed', null, false],
    ] as const) {
      db.prepare('UPDATE neo_todos SET state=?, blocked_by=? WHERE id=?').run(
        state,
        blockedBy,
        't0'
      );
      sessions.recordNeedsYouSince('t0', null);
      expect(Boolean(await sessions.write('claimNeedsYou', 't0', 12))).toBe(eligible);
      expect(sessions.readNeedsYouSince('t0')).toBe(eligible ? 12 : null);
    }
    expect(await sessions.write('claimNeedsYou', 'missing', 13)).toBeNull();
    db.prepare("UPDATE neo_todos SET state='doing' WHERE id='t0'").run();
    db.exec(
      "CREATE TRIGGER reject_incident BEFORE UPDATE OF needs_you_since ON neo_todo_sessions BEGIN SELECT RAISE(ABORT, 'synthetic incident refusal'); END"
    );
    await expect(sessions.write('claimNeedsYou', 't0', 14)).rejects.toThrow(
      'synthetic incident refusal'
    );
    expect(sessions.readNeedsYouSince('t0')).toBeNull();
    db.exec('DROP TRIGGER reject_incident');
    expect(await sessions.write('claimNeedsYou', 't0', 15)).toEqual(todos.getTodo('t0'));
    db.prepare("UPDATE neo_todos SET instruction='Continue synthetic work' WHERE id='t0'").run();
    db.prepare('UPDATE neo_todo_sessions SET target=? WHERE todo_id=?').run(
      JSON.stringify({ verb: 'send', ref }),
      't0'
    );
    sessions.recordRef('t0', ref, 0);
    const context = (await sessions.read('nudgeFacts', 't0'))!;
    expect(context).toEqual({
      todo: todos.getTodo('t0')!,
      ask: todos.getMatter('a')!,
      ref,
      verb: 'send',
      cards: [],
      prior: null,
      lastDeliveryAt: null,
    });
    const now = 20 * 60_000;
    const reminder = { since: 0, nudges: 1, at: now };
    expect(
      await sessions.write(
        'claimNudge',
        { ...context, todo: { ...context.todo, updatedAt: context.todo.updatedAt + 1 } },
        reminder
      )
    ).toBe(false);
    expect(
      await sessions.write('claimNudge', { ...context, ref: { ...ref, id: 'other' } }, reminder)
    ).toBe(false);
    expect(sessions.readNudge('t0')).toBeNull();
    const reminders = await Promise.all([
      sessions.write('claimNudge', context, reminder),
      sessions.write('claimNudge', context, reminder),
    ]);
    expect(reminders.filter(Boolean)).toHaveLength(1);
    expect(sessions.readNudge('t0')).toEqual(reminder);
    await sessions.write('finishNudge', 't0', 0, 1, 0);
    expect(sessions.readNudge('t0')).toEqual({ since: 0, nudges: 0, at: now });
    expect(
      await sessions.write('claimNudge', (await sessions.read('nudgeFacts', 't0'))!, reminder)
    ).toBe(true);
    const newer = { since: now, nudges: 0 };
    sessions.recordNudge('t0', newer);
    await sessions.write('finishNudge', 't0', 0, 1, 3);
    expect(sessions.readNudge('t0')).toEqual(newer);
    sessions.recordCardCheck('t0', { checkedAt: 10, unchecked: false });
    sessions.recordCardCheck('t1', { checkedAt: 10, unchecked: true });
    expect(await sessions.read('hasUncheckedStatus', [])).toBe(false);
    expect(await sessions.read('hasUncheckedStatus', ['t0'])).toBe(false);
    expect(await sessions.read('hasUncheckedStatus', ['t0', 't1'])).toBe(true);
    sessions.recordCardCheck('t1', { checkedAt: 11, unchecked: false });
    expect(await sessions.read('hasUncheckedStatus', ['t0', 't1'])).toBe(false);
    sessions.recordFollowAnchor('t0', 42);
    expect(await sessions.read('turnContext', 't0', ref)).toMatchObject({
      todo: { id: 't0' },
      ask: { id: 'a' },
      cursor: { anchor: 42 },
    });
    const turn = { id: 'turn', at: now };
    const observe = (status: string, focused: boolean) =>
      sessions.turnReports.observe('t0', 'dispatch', ref, { status }, turn, 'recipient', focused);
    const first = await observe('running', true);
    expect(first).toMatchObject({ live: { status: 'running' }, focused: true });
    expect(await observe('done', false)).toEqual(first);
    sessions.recordFollowAnchor('t0', 43);
    expect(await sessions.read('turnCursor', 't0', ref)).toMatchObject({ anchor: 43 });
    const other = { ...ref, daemon: 'other' };
    const reportTodo = todos.getTodo('t0');
    if (!reportTodo) throw new Error('Expected the worker todo to exist');
    expect(await sessions.read('turnReportFacts', 't0', ref)).toEqual({
      todo: reportTodo,
      questionOpen: false,
    });
    expect(await sessions.read('turnReportFacts', 't0', other)).toBeNull();
    expect(await sessions.read('turnContext', 't0', other)).toBeNull();
    expect(await sessions.read('turnCursor', 't0', other)).toBeNull();
    sessions.recordFollowAnchor('t0', 42);
    sessions.recordNudge('t1', {
      ...newer,
      turnQuestion: 'question',
      turnQuestionWait: 17,
      turnQuestionWake: {
        kind: 'turn.report',
        subject: { type: 'todo', id: 't1' },
        since: 17,
        facts: {},
      },
    });
    expect((await sessions.read('followContext', 't1')).wake).toBe(true);
    expect(await sessions.read('turnReportContext', 't0', ['t1', 't0'])).toMatchObject({
      anchor: 42,
      wake: true,
      stages: [{ id: 'question', wait: 17 }, null],
    });
    expect((await sessions.read('turnReportContext', 't0', [])).wake).toBe(false);
    const beforeDone = (await sessions.read('nudgeFacts', 't0'))!;
    db.prepare("UPDATE neo_todos SET state='done' WHERE id='t0'").run();
    expect(await sessions.write('claimNudge', beforeDone, reminder)).toBe(false);
    expect(sessions.readNudge('t0')).toEqual(newer);
  } finally {
    await gateway.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
