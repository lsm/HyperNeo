import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createMailboxEntry } from '../../../packages/daemon/src/lib/mailbox/entry.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoWakeQueueRepository } from '../../../packages/daemon/src/storage/repositories/neo-wake-queue-repository.ts';
import { Database as SQLite } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const path of ['workspace', 'evidence']) mkdirSync(join(run, path), { recursive: true });

let recording = false;
const mainSql: string[] = [];
const prepare = SQLite.prototype.prepare;
SQLite.prototype.prepare = function (...args) {
  const statement = Reflect.apply(prepare, this, args);
  return new Proxy(statement, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      return (...values: unknown[]) => {
        if (recording && /job_queue|neo_todos|neo_matters|neo_session_bindings/.test(args[0]))
          mainSql.push(args[0].replace(/\s+/g, ' ').trim().slice(0, 90));
        return Reflect.apply(value, target, values);
      };
    },
  });
};

const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  createSocket: createLocalSocket,
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
});
hub.registerTransport(transport);

let last = performance.now();
let worstGapMs = 0;
const ticker = setInterval(() => {
  const now = performance.now();
  worstGapMs = Math.max(worstGapMs, now - last - 5);
  last = now;
}, 5);
async function measure<T>(name: string, input: object) {
  await new Promise((done) => setTimeout(done, 200));
  mainSql.length = 0;
  worstGapMs = 0;
  recording = true;
  const started = performance.now();
  const result = await hub.request<T>('operation.invoke', { name, input });
  const replyMs = performance.now() - started;
  await new Promise((done) => setTimeout(done, 20));
  recording = false;
  return {
    result,
    cost: { replyMs: Math.round(replyMs), blockMs: Math.round(worstGapMs), mainSql: [...mainSql] },
  };
}

const NOTES = 3000;
try {
  assert.notEqual(app.server.port, 8399);
  await app.jobProcessor.stop();
  await transport.initialize();
  const neo = 'neo:held-notes';
  const now = new Date().toISOString();
  await app.db.createSession({
    id: neo,
    title: 'Synthetic Neo',
    workspacePath: join(run, 'workspace'),
    createdAt: now,
    lastActiveAt: now,
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: {
      messageCount: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalCost: 0,
      toolCallCount: 0,
    },
  });
  const db = app.db.getDatabase();
  new NeoRepository(db).reserveBinding({ sessionId: neo, kind: 'neo', projectId: null });
  const store = new NeoAskTodoRepository(db);
  for (const id of ['ask', 'other']) {
    store.openMatter({
      id,
      projectId: null,
      sessionId: neo,
      originMessageId: null,
      title: `Synthetic ${id}`,
      request: 'Read quickly',
      createdAt: 1,
    });
    store.addTodo(
      `${id}-todo`,
      id,
      {
        title: `Synthetic ${id} todo`,
        doneWhen: 'The result is recorded',
        check: { pack: 'core', kind: 'evidence', params: { path: '/synthetic' } },
        instruction: 'Do the work',
        named: null,
      },
      1
    );
  }
  const wakes = new NeoWakeQueueRepository(db);
  const hold = (key: string, kind: string, todoId: string, text: string) =>
    wakes.hold(
      createMailboxEntry({
        to: { kind: 'session', sessionId: neo },
        origin: 'neo.attention',
        messageUuid: key,
        message: {
          type: 'user',
          parent_tool_use_id: null,
          message: { content: [{ type: 'text', text }] },
        },
      }),
      undefined,
      {
        kind,
        subject: { type: 'todo', id: todoId },
        since: 1,
        level: 4,
        cardWaitProgress: false,
        latestOnly: false,
        repeats: false,
      }
    );
  db.transaction(() => {
    for (let n = 0; n < NOTES; n++)
      hold(`note-${n}`, 'todo.stalled', 'other-todo', `Waiting report ${n} ${'x'.repeat(8000)}`);
    hold('said-ask', 'helper.report', 'ask-todo', 'Helper: the worker runs again.');
    hold('said-other', 'helper.report', 'other-todo', 'Helper: another ask.');
  })();

  type Said = { ok: boolean; helperSaid?: string[] };
  const matter = await measure<Said>('neo.matter.read', { matterId: 'ask' });
  const todo = await measure<Said>('neo.todo.read', { todoId: 'ask-todo' });
  const report = { waitingReports: NOTES, matter: matter.cost, todo: todo.cost };
  writeFileSync(join(run, 'evidence/ask-open-held-notes.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  for (const { result, cost } of [matter, todo]) {
    assert.equal(result.ok, true);
    assert.deepEqual(result.helperSaid, ['Helper: the worker runs again.']);
    assert.deepEqual(cost.mainSql, [], 'opening must not read the database on the main thread');
    assert(cost.blockMs < 100, `opening blocked the main thread for ${cost.blockMs} ms`);
  }
} finally {
  recording = false;
  clearInterval(ticker);
  SQLite.prototype.prepare = prepare;
  await transport.close();
  await app.cleanup();
}
