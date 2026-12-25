import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NEO_PACK_SWEEP } from '../../../packages/daemon/src/lib/neo/pack-sweep.ts';
import { createOperationMcpServer } from '../../../packages/daemon/src/lib/operations/mcp-server.ts';
import { createOperationRpcHandler } from '../../../packages/daemon/src/lib/operations/rpc-adapter.ts';
import { AnthropicProvider } from '../../../packages/daemon/src/lib/providers/anthropic-provider.ts';
import { getProviderRegistry } from '../../../packages/daemon/src/lib/providers/registry.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { Client } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o755);
const boot = async () => {
  const app = await createDaemonApp({
    config: {
      ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }),
      disableWorktrees: true,
    },
    verbose: false,
  });
  await app.spaceRuntimeService?.ready();
  await app.jobProcessor.stop();
  return app;
};
let app = await boot();
getProviderRegistry().register(new AnthropicProvider());
const checks: string[] = [];
const pass = (name: string) => {
  checks.push(name);
  console.log(`PASS ${name}`);
};
const rounds = () =>
  app.db
    .getDatabase()
    .prepare(
      `SELECT s.id, s.title, s.status, s.parent_id AS parent,
        (SELECT group_concat(json_extract(j.payload, '$.message.message.content'), '
') FROM job_queue j
          WHERE j.queue = 'mailbox' AND json_extract(j.payload, '$.to.sessionId') = s.id) AS brief
      FROM sessions s WHERE s.id LIKE 'neo:goal:%' ORDER BY s.created_at, s.rowid`
    )
    .all() as { id: string; title: string; status: string; parent: string; brief: string | null }[];
const until = async (name: string, ready: () => boolean) => {
  const deadline = Date.now() + 10_000;
  while (!ready()) {
    assert(Date.now() < deadline, `timed out: ${name}`);
    await Bun.sleep(25);
  }
};
const turn = async (sessionId: string) => {
  for (const status of ['processing', 'idle'] as const)
    await app.internalEventBus.publish('session.updated', { sessionId, processingState: { status } });
};
const sweep = async () => {
  const job = app.jobProcessor['handlers'].get(NEO_PACK_SWEEP);
  assert(job);
  await job.handler({ id: crypto.randomUUID(), queue: NEO_PACK_SWEEP, payload: {} } as never);
};
const caller = async (sessionId: string) => {
  const manager = app.sessionManager;
  const server = createOperationMcpServer(
    manager.getOperationRegistry(),
    () => ({ ...manager.resolveCallerScope(sessionId), sessionId: root } as never),
    undefined,
    'neo'
  );
  const client = new Client({ name: 'goal-proof', version: '1' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(right);
  await client.connect(left);
  return {
    invoke: async (name: string, input: object) => {
      const reply = await client.callTool({ name: 'invoke', arguments: { name, input } });
      return JSON.parse((reply.content as { text: string }[])[0].text);
    },
    close: async () => {
      await client.close();
      await server.instance.close();
    },
  };
};
let root = '';
const check = { pack: 'core', kind: 'evidence', params: { path: join(run, 'missing-proof') } };
try {
  const context = { messageId: 'proof', sessionId: 'global', method: 'operation.invoke', timestamp: 'proof' };
  const rpc = createOperationRpcHandler(app.sessionManager.getOperationRegistry(), () => ({}));
  root = ((await rpc({ name: 'neo.open', input: {} }, context)) as { sessionId: string }).sessionId;
  const store = new NeoAskTodoRepository(app.db.getDatabase());
  const at = Date.now();
  for (const id of ['users', 'speed']) {
    store.openMatter({
      id, sessionId: root, projectId: null, originMessageId: `neo-track:${id}`, title: `Goal ${id}`,
      request: `Reach ${id}`, createdAt: at,
    });
    const todo = store.addTodo(
      `${id}-first`, id,
      { title: 'First step', doneWhen: 'Done', check: null, instruction: null, named: null, approvedAt: at, dependsOn: [] },
      at
    );
    store.updateTodo(todo, { state: 'done', report: `${id} went from 60 to 62`, evidence: 'Done', finishedAt: at }, at);
  }
  const neo = await caller(root);
  for (const id of ['users', 'speed']) {
    const set = await neo.invoke('neo.matter.doneWhen', { matterId: id, doneWhen: `${id} target met` });
    assert.equal(set.ok, true, JSON.stringify(set));
  }
  await neo.close();
  await sweep();
  await until('two rounds', () => rounds().filter(({ brief }) => brief).length === 2);
  const [first, second] = rounds();
  for (const [round, mine, other] of [
    [first, 'users', 'speed'],
    [second, 'speed', 'users'],
  ] as const) {
    assert.equal(round.parent, root);
    assert(round.brief!.includes(`${mine} target met`), round.brief!);
    assert(round.brief!.includes(`First step (${mine}-first): ${mine} went from 60 to 62`), round.brief!);
    assert(!round.brief!.includes(`${other} target met`));
    assert(!round.brief!.includes(`${other} went from`));
  }
  const toNeo = app.db.getDatabase()
    .prepare(`SELECT count(*) AS n FROM job_queue WHERE queue = 'mailbox'
      AND json_extract(payload, '$.to.sessionId') = ? AND payload LIKE '%all todos are finished%'`)
    .get(root) as { n: number };
  assert.equal(toNeo.n, 0);
  pass('two goals get two fresh sessions at once, and Neo gets nothing');

  const live = await app.sessionManager.getSessionForControl(first.id);
  const parent = await app.sessionManager.getSessionForControl(root);
  assert(live && parent);
  const tools = async (session: typeof live) => {
    const options = await session.optionsBuilder.build();
    return {
      allowed: options.allowedTools,
      disallowed: options.disallowedTools,
      servers: Object.keys(options.mcpServers ?? {}).sort(),
    };
  };
  assert.deepEqual(await tools(live), await tools(parent));
  pass('a goal round has the same tools as Neo');

  const users = await caller(first.id);
  const added = await users.invoke('neo.todo.add', {
    askId: 'users', after: ['users-first'], title: 'Second step', doneWhen: 'Posted',
    instruction: 'Write the post.', check,
    plan: false, named: { workKind: 'general' },
  });
  assert.equal(added.ok, true, JSON.stringify(added));
  const waiting = await users.invoke('neo.todo.wait', {
    todoId: added.todo.id, reason: 'The post goes out in an hour', reviewAt: Date.now() + 3_600_000,
  });
  assert.equal(waiting.ok, true, JSON.stringify(waiting));
  await users.close();
  const speed = await caller(second.id);
  const asked = await speed.invoke('neo.question.ask', {
    askId: 'speed', kind: 'choice', text: 'The page loads in one second. Is the goal met?',
    options: ['Yes', 'No'], retireWhen: check,
  });
  assert.equal(asked.ok, true, JSON.stringify(asked));
  await speed.close();
  pass('a goal round adds the next todo, waits for a time and asks the human');

  await turn(first.id);
  await turn(second.id);
  await until('both closed', () => rounds().every(({ status }) => status === 'archived'));
  await sweep();
  await Bun.sleep(300);
  assert.equal(rounds().length, 2);
  pass('both sessions close and nothing starts while a todo or card is open');

  const questionId = asked.question?.id ?? asked.questionId;
  assert(questionId, JSON.stringify(asked));
  const answered = (await rpc({ name: 'neo.question.answer', input: { questionId, answer: ['No'] } }, context)) as { ok: boolean };
  assert.equal(answered.ok, true, JSON.stringify(answered));
  await until('the next round', () => !!rounds()[2]?.brief);
  const third = rounds()[2];
  assert(third.brief!.includes('speed target met'));
  pass('the answer starts the next round for that goal only');

  const later = Date.now();
  for (const id of ['fresh', 'cancelled']) {
    store.openMatter({
      id, sessionId: root, projectId: null, originMessageId: `neo-track:${id}`, title: `Goal ${id}`,
      request: `Reach ${id}`, createdAt: later,
    });
    if (id === 'cancelled') {
      const todo = store.addTodo(
        `${id}-first`, id,
        { title: 'Dropped step', doneWhen: 'Done', check: null, instruction: null, named: null, approvedAt: later, dependsOn: [] },
        later
      );
      store.updateTodo(todo, { state: 'removed' }, later);
    }
  }
  const setter = await caller(root);
  for (const id of ['fresh', 'cancelled']) {
    const set = await setter.invoke('neo.matter.doneWhen', { matterId: id, doneWhen: `${id} target met` });
    assert.equal(set.ok, true, JSON.stringify(set));
  }
  await setter.close();
  await sweep();
  await until('goals without a finished step', () =>
    ['fresh', 'cancelled'].every((id) =>
      rounds().some(({ brief }) => brief?.includes(`${id} target met`) && brief.includes('None yet.'))
    )
  );
  pass('a goal with no steps, or only cancelled ones, starts at the next sweep');

  await app.cleanup();
  app = await boot();
  await until('restart cleanup', () => rounds().every(({ status }) => status === 'archived'));
  pass('a restart closes the round that was left open');
} finally {
  writeFileSync(join(run, 'evidence/goal-next-step.json'), JSON.stringify({ checks, rounds: rounds() }, null, 2));
  await app.cleanup();
}
