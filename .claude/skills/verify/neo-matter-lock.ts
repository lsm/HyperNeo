import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NEO_PACK_SWEEP } from '../../../packages/daemon/src/lib/neo/pack-sweep.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoMatterRepository } from '../../../packages/daemon/src/storage/repositories/neo-matter-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

type Reply = Record<string, unknown>;
const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
mkdirSync(join(run, 'evidence'));
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o755);

const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }),
    disableWorktrees: true,
  },
  verbose: false,
});
const evidence: Record<string, unknown> = {};
const hub = new MessageHub({ defaultSessionId: 'global' });
let transport: WebSocketClientTransport | undefined;
try {
  assert(app.server.port > 0 && app.server.port !== 8399);
  await app.spaceRuntimeService?.ready();
  await app.jobProcessor.stop();
  const manager = app.sessionManager;
  const db = app.db.getDatabase();
  const root = await manager.createSession({ sessionId: `neo:${crypto.randomUUID()}`, title: 'Neo' });
  db.prepare("INSERT INTO neo_session_bindings (session_id, kind) VALUES (?, 'neo')").run(root);
  const worker = await manager.createSession({ sessionId: crypto.randomUUID(), title: 'Worker' });

  const since = Date.now() - 5 * 3_600_000;
  const matters = new NeoMatterRepository(db);
  const workers = new NeoTodoSessionRepository(db);
  const addTodo = (id: string, matterId: string, dependsOn: string[] = []) =>
    matters.addTodo(
      id,
      matterId,
      {
        title: id,
        doneWhen: 'Observed',
        check: null,
        named: null,
        instruction: 'Do the synthetic step.',
        approvedAt: since,
        dependsOn,
      },
      since
    );
  for (const matterId of ['login', 'billing', 'chart']) {
    matters.openMatter({
      id: matterId,
      sessionId: root,
      projectId: null,
      originMessageId: null,
      title: matterId,
      request: 'Synthetic work',
      createdAt: since,
    });
    const todo = addTodo(`${matterId}-stuck`, matterId);
    matters.updateTodo(todo, { state: 'blocked', blockedBy: 'stalled' }, since);
    addTodo(`${matterId}-later`, matterId, [todo.id]);
    db.prepare(
      "INSERT INTO neo_turn_told (kind, subject_type, id, since, times, told_at) VALUES ('todo.stalled', 'todo', ?, ?, 1, ?)"
    ).run(todo.id, since, since);
  }
  const ref = { adapter: 'hyperneo', id: worker };
  const working = addTodo('login-working', 'login');
  workers.create(working.id, { verb: 'send', ref });
  workers.recordRef(working.id, ref, since);
  matters.updateTodo(working, { state: 'doing', startedAt: since }, since);

  const door = async (id: string) => {
    const session = await manager.getSessionForControl(id);
    const server = (await session!.getOperationMcpServer())!;
    const client = new Client({ name: 'lock-proof', version: '1' });
    const [left, right] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(right);
    await client.connect(left);
    return async (name: string, input: object) => {
      const reply = await client.callTool({ name: 'invoke', arguments: { name, input } });
      assert(Array.isArray(reply.content) && reply.content[0]?.type === 'text');
      return JSON.parse(reply.content[0].text) as Reply;
    };
  };
  const url = `ws://127.0.0.1:${app.server.port}/ws`;
  transport = new WebSocketClientTransport({ url, createSocket: () => createLocalSocket(url) });
  hub.registerTransport(transport);
  await transport.connect();
  const asHuman = (name: string, input: object) =>
    hub.request<Reply>('operation.invoke', { name, input });
  const asNeo = await door(root);
  const asWorker = await door(worker);

  const rounds = () =>
    (
      db
        .prepare(
          `SELECT json_extract(payload, '$.message.message.content') AS text FROM job_queue
            WHERE queue = 'mailbox' AND json_extract(payload, '$.to.sessionId') = ?
            ORDER BY created_at, rowid`
        )
        .all(root) as { text: string }[]
    ).map(({ text }) => String(text));
  const sweepJob = app.jobProcessor['handlers'].get(NEO_PACK_SWEEP);
  assert(sweepJob, 'the daemon registers its sweep');
  const sweep = async (name: string) => {
    const before = rounds().length;
    await sweepJob.handler({ id: name, queue: NEO_PACK_SWEEP, payload: {} } as never);
    await Bun.sleep(300);
    const fresh = rounds().slice(before).join('\n');
    evidence[name] = fresh;
    return fresh;
  };
  const takenBack = (reply: Reply) =>
    reply.code === 'forbidden' && /Neo has taken this back/.test(String(reply.message));

  await asNeo('neo.todo.read', { todoId: 'chart-stuck' });
  const first = await sweep('first round');
  assert.match(first, /A clone is handling this: Todo "login-stuck"/);
  assert.match(first, /A clone is handling this: Todo "billing-stuck"/);
  assert.match(first, /## P3[\s\S]*Todo "chart-stuck"/, 'Neo keeps the matter it read');
  const clones = db.prepare("SELECT id FROM sessions WHERE id LIKE 'neo:clone:%'").all() as {
    id: string;
  }[];
  assert.equal(clones.length, 1);
  const asHelper = await door(clones[0]!.id);

  const held = /^The helper has had this since \d{4}-/;
  const heldRead = await asNeo('neo.todo.read', { todoId: 'login-working' });
  evidence.heldRead = heldRead.heldBy;
  assert.match(String(heldRead.heldBy), held);
  assert.match(String((await asNeo('neo.matter.read', { matterId: 'login' })).heldBy), held);
  assert.match(String((await asHuman('neo.matter.read', { matterId: 'login' })).heldBy), held);
  assert.equal((await asHelper('neo.todo.read', { todoId: 'login-stuck' })).heldBy, undefined);
  assert.equal((await asNeo('neo.matter.read', { matterId: 'chart' })).heldBy, undefined);

  const listed = await asHelper('operations.list', {});
  assert(Array.isArray(listed.prefixes) && listed.prefixes.length > 0, 'the helper may list');
  const described = await asHelper('operations.describe', { name: 'neo.todo.wait' });
  assert.equal(described.name, 'neo.todo.wait');

  const changeAsHelper = (matterId: string) =>
    asHelper('neo.todo.wait', {
      todoId: `${matterId}-later`,
      reason: 'Waiting for the synthetic build.',
      reviewAt: Date.now() + 3_600_000,
    });
  evidence.helperOnItsMatter = await changeAsHelper('login');
  assert.equal((evidence.helperOnItsMatter as Reply).ok, true);
  evidence.helperOnNeosMatter = await changeAsHelper('chart');
  assert(takenBack(evidence.helperOnNeosMatter as Reply));

  evidence.progressReport = await asWorker('message.send', {
    to: root,
    kind: 'done',
    text: 'Synthetic progress on login.',
  });
  await sweep('progress on a held matter');
  assert.doesNotMatch(rounds().join('\n'), /Synthetic progress/);

  evidence.urgentReport = await asWorker('message.send', {
    to: root,
    kind: 'failed',
    text: 'Synthetic failure on login.',
  });
  await sweep('failure on a held matter');
  const told = rounds().join('\n');
  evidence.rounds = rounds();
  assert.match(told, /## P1[\s\S]*Synthetic failure on login/);
  assert.match(told, /Synthetic progress on login/);
  assert.equal((await asNeo('neo.todo.read', { todoId: 'login-stuck' })).heldBy, undefined);
  evidence.helperAfterFailure = await changeAsHelper('login');
  assert(takenBack(evidence.helperAfterFailure as Reply));

  assert.match(String((await asNeo('neo.matter.read', { matterId: 'billing' })).heldBy), held);
  evidence.humanEdit = await asHuman('neo.todo.edit', {
    todoId: 'billing-stuck',
    title: 'Billing, as the human wants it',
  });
  assert.equal((evidence.humanEdit as Reply).ok, true);
  assert.equal((await asHuman('neo.matter.read', { matterId: 'billing' })).heldBy, undefined);
  evidence.helperAfterHuman = await changeAsHelper('billing');
  assert(takenBack(evidence.helperAfterHuman as Reply));
  console.log('PASS the helper holds whole matters until Neo or the human acts, or a P1 arrives');
} finally {
  writeFileSync(join(run, 'evidence/neo-matter-lock.json'), JSON.stringify(evidence, null, 2));
  await transport?.close();
  await app.cleanup();
}
