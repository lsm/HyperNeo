import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { WorkRef, WorkTurnFact } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { WorkTurnRepository } from '../../../packages/daemon/src/storage/repositories/work-turn-repository.ts';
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
  const sessionId = 'neo:work-accounts';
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
  for (const [id, state, finishedAt] of [['both', 'failed', since], ['gap', 'removed', since + 1], ['later', 'done', until]] as const) {
    const todo = store.addTodo(id, matter.id, draft, since - 500);
    store.updateTodo(todo, { state, finishedAt }, finishedAt);
  }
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
  const turns = new WorkTurnRepository(db);
  const record = (ref: WorkRef, id: string, endedAt: number, usage?: WorkTurnFact['usage']) =>
    turns.record(ref, [{
      id, startedAt: endedAt - 20, endedAt, ended: 'completed', urls: [], finalUrls: [],
      inputs: [], complete: true, cursor: '{}', ...(usage ? { usage } : {}),
    }]);
  const usage = {
    models: [{ model: 'fixture', rounds: 1, input: 10, cacheRead: 3, cacheWrite: 2, output: 5 }],
    context: { first: 10, peak: 20 },
    usageComplete: true,
  };
  await record(codex, 'earlier-attributed', since - 1, usage);
  await record(claude, 'second-attributed', since + 1, usage);
  await record(adopted, 'unassigned', since + 2);
  await record(unrelated, 'unrelated', since + 3);
  await record(unrelated, 'outside-window', until);

  const name = 'neo.todo.accounts';
  const input = { since, until };
  const rpc = await hub.request<{
    ok: boolean;
    rows: { todoId: string; state: string; turns: { id: string; usage?: unknown }[]; usageComplete: boolean; size?: unknown; rework?: unknown }[];
    unattributedByAdapter: Record<string, { total: number; withoutTodo: number; share: number }>;
  }>('operation.invoke', { name, input });
  assert.equal(rpc.ok, true, JSON.stringify(rpc));
  assert.deepEqual(rpc.rows.map(({ todoId, state, usageComplete }) => ({ todoId, state, usageComplete })), [
    { todoId: 'both', state: 'failed', usageComplete: true },
    { todoId: 'gap', state: 'removed', usageComplete: false },
  ]);
  assert.deepEqual(rpc.rows[0]!.turns.map(({ id, usage: turnUsage }) => ({ id, usage: turnUsage })), [
    { id: 'earlier-attributed', usage },
    { id: 'second-attributed', usage },
  ]);
  assert.equal(rpc.rows[0]!.size, undefined);
  assert.equal(rpc.rows[0]!.rework, undefined);
  assert.deepEqual(rpc.unattributedByAdapter, {
    'claude-code': { total: 2, withoutTodo: 1, share: 0.5 },
    'codex-desktop': { total: 1, withoutTodo: 1, share: 1 },
  });
  const mcp = createOperationMcpHandler(app.sessionManager.getOperationRegistry(), () => ({ sessionId, role: 'neo' }));
  const reply = await mcp({ name, input });
  assert.deepEqual(JSON.parse(reply.content[0].text), rpc);
  writeFileSync(join(run, 'evidence/todo-work-accounts.json'), JSON.stringify(rpc, null, 2));
  console.log(`PASS work accounts through RPC and Neo MCP: ${rpc.rows.length} accounts, ${Object.keys(rpc.unattributedByAdapter).length} adapters`);
} finally {
  await transport.close();
  await app.cleanup();
}
