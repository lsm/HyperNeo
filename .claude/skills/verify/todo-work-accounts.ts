import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { readClaudeTurnFacts } from '../../../packages/daemon/src/lib/drivers/claude-turn-facts.ts';
import type { WorkRef, WorkTurnFact } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { WorkTurnRepository } from '../../../packages/daemon/src/storage/repositories/work-turn-repository.ts';
import { WorkDeliveryInputRepository } from '../../../packages/daemon/src/storage/repositories/work-delivery-input-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { seedHistoricalAsk } from './accepted-ask-fixtures.ts';

const [mode, directory] = process.argv.slice(2);
const run = resolve(directory);
assert.equal(mode, 'verify');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'workspace'), { recursive: true });
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
  },
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: createLocalSocket,
});
hub.registerTransport(transport);

try {
  await app.spaceRuntimeService?.ready();
  await app.jobProcessor.stop();
  await transport.initialize();
  const db = app.db.getDatabase();
  const store = new NeoAskTodoRepository(db);
  const sessionId = 'neo:10000000-0000-4000-8000-000000009732';
  await app.db.createSession({
    id: sessionId,
    title: 'Work accounts proof',
    workspacePath: join(run, 'workspace'),
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  new NeoRepository(db).reserveBinding({ sessionId, kind: 'neo', projectId: null });
  const matter = seedHistoricalAsk(store, sessionId, { title: 'Synthetic work', request: 'Test the public accounts reader' });
  const since = Date.now();
  const until = since + 100;
  const draft = { title: 'Synthetic', doneWhen: 'Done', check: null, instruction: null, named: { workKind: 'investigate' } };
  const name = 'neo.todo.accounts';
  const day = 24 * 60 * 60 * 1000;
  db.prepare("UPDATE migration_markers SET applied_at = ? WHERE key = 'migration_541'").run(since - 2 * day);
  mkdirSync(join(run, 'evidence'), { recursive: true });
  for (const [id, finishedAt] of [
    ['recent', since - 60_000], ['started', since - 59_000], ['notice', since - 58_000], ['expired', since - day - 60_000],
  ] as const) {
    const closed = store.openMatter({
      id: crypto.randomUUID(), sessionId, projectId: null, originMessageId: null,
      title: id, request: 'Finish before worker turns are read', createdAt: finishedAt - 100,
    });
    const todo = store.addTodo(id, closed.id, draft, finishedAt - 100);
    const worker = crypto.randomUUID();
    const ref = { adapter: 'hyperneo', id: worker };
    const timestamp = new Date(finishedAt - 10).toISOString();
    await app.db.createSession({
      id: worker, title: id, workspacePath: join(run, 'workspace'), createdAt: timestamp,
      lastActiveAt: timestamp, status: id === 'notice' ? 'active' : 'archived', config: { queryMode: 'manual' },
      metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
    });
    let inputId = `${id}-input`;
    if (id === 'started') {
      db.prepare('INSERT INTO work_started_sessions (adapter, id, started_at, todo_id) VALUES (?, ?, ?, ?)')
        .run(ref.adapter, ref.id, finishedAt - 50, id);
    } else if (id === 'notice') {
      const sessions = new NeoTodoSessionRepository(db);
      sessions.create(todo.id, { verb: 'start', adapter: 'hyperneo' });
      sessions.recordRef(todo.id, ref, finishedAt - 100);
      const registry = app.sessionManager.getOperationRegistry();
      const caller = { source: 'internal', role: 'neo', sessionId } as const;
      await invokeOperation(registry, 'work.status', { ref }, caller);
      const accepted = await invokeOperation(registry, 'work.send', { ref, notice: true, message: 'Do it' }, caller);
      assert(accepted.kind === 'completed' && (accepted.value as { ok?: boolean }).ok, JSON.stringify(accepted));
      app.jobProcessor.start();
      try {
        const inputs = new WorkDeliveryInputRepository(db);
        const deadline = performance.now() + 15_000;
        for (;;) {
          const row = inputs.list(ref).find(({ message }) => message === 'Do it');
          if (row?.outcome) {
            assert('ref' in row.outcome && row.outcome.receipt, JSON.stringify(row.outcome));
            inputId = row.outcome.receipt.inputId;
            break;
          }
          assert(performance.now() < deadline, 'the notice did not reach the worker');
          await new Promise((done) => setTimeout(done, 20));
        }
      } finally {
        await app.jobProcessor.stop();
      }
      const consumed = db.prepare(`UPDATE sdk_messages SET timestamp = ?, consumed_seq = 1, send_status = 'consumed'
        WHERE session_id = ? AND sdk_uuid = ?`).run(timestamp, worker, inputId);
      assert.equal(consumed.changes, 1, 'the real notice should have one SDK input');
      db.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run(worker);
      db.prepare('DELETE FROM neo_todo_sessions WHERE todo_id = ?').run(todo.id);
    } else {
      db.prepare(`INSERT INTO work_delivery_inputs
        (id, todo_id, origin_session_id, target, message, accepted_at, deadline_at, outcome)
        VALUES (?, ?, ?, ?, 'synthetic', ?, ?, ?)`)
        .run(`${id}-send`, id, sessionId, JSON.stringify({ verb: 'send', ref }), finishedAt - 100, finishedAt,
          JSON.stringify({ ref, receipt: { inputId } }));
    }
    const sdk = db.prepare(`INSERT INTO sdk_messages
      (id, session_id, message_type, message_subtype, sdk_message, timestamp, sdk_uuid, consumed_seq, is_terminal, send_status, first_block_type)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'consumed', ?)`);
    if (id !== 'notice') sdk.run(inputId, worker, 'user', null, JSON.stringify({ type: 'user', uuid: inputId, message: { content: 'Do it' } }),
      timestamp, inputId, 1, 0, 'text');
    sdk.run(`${id}-assistant`, worker, 'assistant', null, JSON.stringify({ type: 'assistant', uuid: `${id}-assistant`,
      message: { id: `${id}-call`, model: 'fixture', usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: 'text', text: 'Done' }] } }),
      timestamp, `${id}-assistant`, null, 0, 'text');
    sdk.run(`${id}-result`, worker, 'result', 'success', JSON.stringify({ type: 'result', subtype: 'success', uuid: `${id}-result`, result: 'Done' }),
      timestamp, `${id}-result`, 1, 1, null);
    store.updateTodo(todo, { state: 'done', finishedAt }, finishedAt);
    store.settleMatter(closed, 'done', 'Done', finishedAt);
  }
  const readFinished = async (from = since - 2 * day) => {
    const response = await hub.request<{
      ok: boolean;
      rows: { todoId: string; turns: { usage?: unknown }[]; usageComplete: boolean }[];
    }>('operation.invoke', { name, input: { since: from, until: since } });
    assert.equal(response.ok, true, JSON.stringify(response));
    return response.rows.map(({ todoId, turns, usageComplete }) => ({ todoId, turns: turns.length, usageComplete }));
  };
  const beforeSweep = await readFinished();
  assert.deepEqual(beforeSweep, [
    { todoId: 'expired', turns: 0, usageComplete: false },
    { todoId: 'recent', turns: 0, usageComplete: false },
    { todoId: 'started', turns: 0, usageComplete: false },
    { todoId: 'notice', turns: 0, usageComplete: false },
  ]);
  const sweep = app.jobQueue.enqueue({ queue: 'neo.pack.sweep', payload: { scope: 'neo' }, runAt: Date.now(), maxRetries: 0 });
  app.jobProcessor.start();
  const deadline = performance.now() + 25_000;
  for (;;) {
    const current = app.jobQueue.getJob(sweep.id);
    if (current?.status === 'completed') break;
    assert.notEqual(current?.status, 'dead', JSON.stringify(current));
    assert(performance.now() < deadline, 'pack sweep did not complete');
    await new Promise((done) => setTimeout(done, 20));
  }
  await app.jobProcessor.stop();
  const afterSweep = await readFinished();
  const narrowWindow = await readFinished(since - 58_005);
  writeFileSync(join(run, 'evidence/finished-todo-turns.json'), JSON.stringify({ beforeSweep, afterSweep, narrowWindow }, null, 2));
  assert.deepEqual(afterSweep, [
    { todoId: 'expired', turns: 0, usageComplete: false },
    { todoId: 'recent', turns: 1, usageComplete: true },
    { todoId: 'started', turns: 1, usageComplete: true },
    { todoId: 'notice', turns: 1, usageComplete: true },
  ]);
  assert.deepEqual(narrowWindow, [{ todoId: 'notice', turns: 1, usageComplete: true }]);
  console.log('PASS pack sweep attributes three archived worker turns with complete usage, including a worker reached only by a notice');

  for (const [id, state, finishedAt] of [['both', 'blocked', since], ['gap', 'removed', since + 1], ['later', 'done', until]] as const) {
    const todo = store.addTodo(id, matter.id, draft, since - 500);
    store.updateTodo(todo, state === 'blocked' ? { state, blockedBy: 'failure' } : { state, finishedAt }, finishedAt);
  }
  const size = { files: 2, lines: 17, testLines: 8 };
  const prUrl = 'https://github.com/fixture/work/pull/12';
  const coding = store.addTodo('coding', matter.id, {
    ...draft,
    named: { workKind: 'coding.write' },
    estimate: { ...size, by: 'design' },
    check: { pack: 'coding', kind: 'pr_merged', params: { urls: [prUrl] } },
  }, since - 500);
  store.updateTodo(coding, { state: 'done', finishedAt: since + 2 }, since + 2);
  db.prepare(`INSERT INTO pack_coding_pr_measurements
    (repo, number, head, changes_requested, failing, merged, observed, size_json)
    VALUES ('fixture/work', 12, 'head', 1, 0, 1, 1, ?)`).run(JSON.stringify(size));
  const codex = { adapter: 'codex-desktop', id: 'first' } as const;
  const claude = { adapter: 'claude-code', id: 'second' } as const;
  const adopted = { adapter: 'codex-desktop', id: 'adopted' } as const;
  const unrelated = { adapter: 'claude-code', id: 'unrelated' } as const;
  for (const ref of [codex, claude]) {
    db.prepare('INSERT INTO work_started_sessions (adapter, id, started_at, todo_id) VALUES (?, ?, ?, ?)')
      .run(ref.adapter, ref.id, since, 'both');
  }
  db.prepare('INSERT INTO work_adoptions (todo_id, adapter, id, at) VALUES (?, ?, ?, ?)')
    .run('gap', adopted.adapter, adopted.id, since);
  db.prepare(`INSERT INTO work_delivery_inputs
    (id, todo_id, origin_session_id, target, message, accepted_at, deadline_at, outcome)
    VALUES ('gap-send', 'gap', ?, ?, 'synthetic', ?, ?, ?)`)
    .run(sessionId, JSON.stringify({ verb: 'send', ref: adopted }), since, until,
      JSON.stringify({ ref: adopted, receipt: { inputId: 'adopted-attributed' } }));
  const turns = new WorkTurnRepository(db);
  const record = (ref: WorkRef, id: string, endedAt: number, usage?: WorkTurnFact['usage']) =>
    turns.record(ref, [{
      id, startedAt: endedAt - 20, endedAt, ended: 'completed', urls: [], finalUrls: [],
      inputs: [], complete: true, cursor: '{"seq":1,"consumed":1}', ...(usage ? { usage } : {}),
    }]);
  const usage = {
    models: [{ model: 'fixture', rounds: 1, input: 10, cacheRead: 3, cacheWrite: 2, output: 5 }],
    context: { first: 10, peak: 20 },
    usageComplete: true,
  };
  await record(codex, 'earlier-attributed', since - 1, usage);
  await record(claude, 'second-attributed', since + 1, usage);
  await record(adopted, 'adopted-attributed', since + 1, usage);
  await record(adopted, 'unassigned', since + 2);
  await record(unrelated, 'unrelated', since + 3);
  await record(unrelated, 'outside-window', until);

  const input = { since, until };
  const read = () => hub.request<{
    ok: boolean;
    rows: { todoId: string; state: string; turns: { id: string; usage?: unknown }[]; usageComplete: boolean; size?: unknown; rework?: unknown }[];
    unattributedByAdapter: Record<string, { total: number; withoutTodo: number; share: number }>;
  }>('operation.invoke', { name, input });
  const rpc = await read();
  assert.equal(rpc.ok, true, JSON.stringify(rpc));
  assert.deepEqual(rpc.rows.map(({ todoId, state, usageComplete }) => ({ todoId, state, usageComplete })), [
    { todoId: 'both', state: 'failed', usageComplete: true },
    { todoId: 'gap', state: 'removed', usageComplete: false },
    { todoId: 'coding', state: 'done', usageComplete: false },
  ]);
  assert.deepEqual(rpc.rows[0]!.turns.map(({ id, usage: turnUsage }) => ({ id, usage: turnUsage })), [
    { id: 'earlier-attributed', usage },
    { id: 'second-attributed', usage },
  ]);
  assert.deepEqual(rpc.rows[1]!.turns.map(({ id, usage: turnUsage }) => ({ id, usage: turnUsage })), [
    { id: 'adopted-attributed', usage },
  ]);
  assert.equal(rpc.rows[0]!.size, undefined);
  assert.equal(rpc.rows[0]!.rework, undefined);
  assert.deepEqual(rpc.rows[2]!.size, size);
  assert.deepEqual(rpc.rows[2]!.rework, { changes_requested: 1, failing: 0 });
  assert.deepEqual(rpc.unattributedByAdapter, {
    'claude-code': { total: 2, withoutTodo: 1, share: 0.5 },
    'codex-desktop': { total: 2, withoutTodo: 1, share: 0.5 },
  });
  const mcp = createOperationMcpHandler(app.sessionManager.getOperationRegistry(), () => ({ sessionId, role: 'neo' }));
  const reply = await mcp({ name, input });
  assert.deepEqual(JSON.parse(reply.content[0].text), rpc);
  await record(codex, 'turn-at-until', until);
  await record(claude, 'turn-after-until', until + 1, usage);
  assert.deepEqual(await read(), rpc, 'A later account-worker turn must not affect the interval');
  console.log('PASS account-worker turns ending at or after until do not change the result');
  const unbound = createOperationMcpHandler(app.sessionManager.getOperationRegistry(), () => ({
    sessionId: 'unbound', role: 'neo',
  }));
  const refused = await unbound({ name, input });
  assert.deepEqual(JSON.parse(refused.content[0].text), {
    ok: false, reason: 'This operation belongs to Neo.',
  });
  console.log('PASS an unbound session receives a Neo admission refusal');
  const notices = new WorkDeliveryInputRepository(db);
  const noticeId = await notices.accept(null, sessionId, { verb: 'send', ref: codex }, 'Update', since + 3, true);
  const notice = notices.list(codex).find(row => row.id === noticeId);
  assert(notice && notice.todoId === null && notice.target.noticeTodoId === undefined);
  const afterNotice = await read();
  const original = afterNotice.rows.find(({ todoId }) => todoId === 'both');
  assert.equal(original?.turns.length, 2, 'A notice without a todo must preserve both starter turns');
  assert.deepEqual(afterNotice, rpc);
  console.log('PASS an unbound notice keeps both starter turns and complete usage');
  const claimant = store.addTodo('claimant', matter.id, draft, since + 4);
  const sessions = new NeoTodoSessionRepository(db);
  assert(sessions.claimWorker(codex, claimant.id));
  assert.deepEqual(await read(), rpc, 'A new claim alone must not move turns to a different todo');

  db.prepare(`INSERT INTO work_delivery_inputs
    (id, todo_id, origin_session_id, target, message, accepted_at, deadline_at, outcome)
    VALUES ('claimant-send', ?, ?, ?, 'synthetic', ?, ?, ?)`)
    .run(claimant.id, sessionId, JSON.stringify({ verb: 'send', ref: codex }), since + 4, until,
      JSON.stringify({ ref: codex, receipt: { inputId: 'claimant-attributed' } }));
  await record(codex, 'claimant-attributed', since + 5, usage);
  store.updateTodo(claimant, { state: 'done', finishedAt: since + 6 }, since + 6);
  const afterReuse = await read();
  const starterAccount = afterReuse.rows.find(({ todoId }) => todoId === 'both');
  const claimantAccount = afterReuse.rows.find(({ todoId }) => todoId === claimant.id);
  assert.deepEqual(starterAccount?.turns.map(({ id }) => id), ['second-attributed']);
  assert.equal(starterAccount?.usageComplete, false);
  assert.deepEqual(claimantAccount?.turns.map(({ id }) => id), ['claimant-attributed']);
  assert.equal(claimantAccount?.usageComplete, false);
  console.log('PASS a claim preserves starter credit; a subsequent delivery credits only its matching turn');

  const desktop = { adapter: 'claude-desktop', id: 'continued' } as const;
  const continued = store.addTodo('continued', matter.id, draft, since - 500);
  db.prepare(`INSERT INTO work_delivery_inputs
    (id, todo_id, origin_session_id, target, message, accepted_at, deadline_at, outcome)
    VALUES ('continued-send', 'continued', ?, ?, 'synthetic', ?, ?, ?)`)
    .run(sessionId, JSON.stringify({ verb: 'send', ref: desktop }), since - 500, until,
      JSON.stringify({ ref: desktop, receipt: { inputId: 'continued-input' } }));
  const transcript = join(run, 'continued.jsonl');
  writeFileSync(transcript, [
    {
      type: 'user', uuid: 'transcript-row', isMeta: true, timestamp: new Date(since - 30),
      origin: { kind: 'peer', msg_id: 'continued-input', body: 'synthetic' },
    },
    {
      type: 'assistant', uuid: 'continued-keyed', timestamp: new Date(since - 20),
      message: { id: 'reply', model: 'fixture', stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 } },
    },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n');
  await turns.record(desktop, await readClaudeTurnFacts(transcript));
  await record(desktop, 'continued-reminder', since + 7, usage);
  const narrow = await read();
  assert.deepEqual(narrow.unattributedByAdapter['claude-desktop'], { total: 1, withoutTodo: 0, share: 0 });
  store.updateTodo(continued, { state: 'done', finishedAt: since + 8 }, since + 8);
  const afterContinue = await read();
  const continuedAccount = afterContinue.rows.find(({ todoId }) => todoId === continued.id);
  assert.deepEqual(continuedAccount?.turns.map(({ id }) => id), ['continued-keyed', 'continued-reminder']);
  assert.equal(continuedAccount?.usageComplete, true);
  console.log('PASS an unkeyed Claude Desktop turn takes the todo of its previous turn, also across the window start');
  writeFileSync(join(run, 'evidence/todo-work-accounts.json'), JSON.stringify({ initial: rpc, afterReuse, afterContinue }, null, 2));
  console.log(`PASS work accounts through RPC and Neo MCP: ${rpc.rows.length} accounts, ${Object.keys(rpc.unattributedByAdapter).length} adapters`);
} finally {
  await transport.close();
  await app.cleanup();
}
