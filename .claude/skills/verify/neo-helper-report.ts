import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createMailboxEntry } from '../../../packages/daemon/src/lib/mailbox/entry.ts';
import { NEO_PACK_SWEEP } from '../../../packages/daemon/src/lib/neo/pack-sweep.ts';
import { executeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { NeoMatterRepository } from '../../../packages/daemon/src/storage/repositories/neo-matter-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { NeoWakeQueueRepository } from '../../../packages/daemon/src/storage/repositories/neo-wake-queue-repository.ts';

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
try {
  assert(app.server.port > 0 && app.server.port !== 8399);
  await app.spaceRuntimeService?.ready();
  await app.jobProcessor.stop();
  const manager = app.sessionManager;
  const db = app.db.getDatabase();
  const root = await manager.createSession({ sessionId: `neo:${crypto.randomUUID()}`, title: 'Neo' });
  db.prepare("INSERT INTO neo_session_bindings (session_id, kind) VALUES (?, 'neo')").run(root);
  const since = Date.now() - 5 * 3_600_000;
  const matters = new NeoMatterRepository(db);
  const workers = new NeoTodoSessionRepository(db);
  const items = { retry: 'login', copy: 'login', chart: 'charts', stalled: 'release' };
  for (const id of new Set(Object.values(items)))
    matters.openMatter({
      id,
      sessionId: root,
      projectId: null,
      originMessageId: null,
      title: id,
      request: 'Synthetic work',
      createdAt: since,
    });
  for (const [id, matterId] of Object.entries(items)) {
    const worker = await manager.createSession({ sessionId: crypto.randomUUID(), title: id });
    const todo = matters.addTodo(
      id,
      matterId,
      {
        title: `Synthetic ${id}`,
        doneWhen: 'Observed',
        check: null,
        named: null,
        instruction: 'Do the synthetic step.',
        approvedAt: since,
        dependsOn: [],
      },
      since
    );
    const ref = { adapter: 'hyperneo', id: worker };
    workers.create(id, { verb: 'send', ref });
    workers.recordRef(id, ref, since);
    matters.updateTodo(todo, { state: 'doing', startedAt: since }, since);
    if (id === 'stalled') {
      matters.updateTodo(todo, { state: 'blocked', blockedBy: 'stalled' }, since);
      db.prepare(
        "INSERT INTO neo_turn_told (kind, subject_type, id, since, times, told_at) VALUES ('todo.stalled', 'todo', ?, ?, 1, ?)"
      ).run(id, since, since);
      continue;
    }
    const subject = { type: 'todo', id };
    db.prepare(
      "INSERT INTO neo_turn_told (kind, subject_type, id, since, times, told_at) VALUES ('todo.blocked', 'todo', ?, ?, 1, ?)"
    ).run(id, since, since);
    new NeoWakeQueueRepository(db).holdOnce(
      createMailboxEntry({
        to: { kind: 'session', sessionId: root },
        origin: 'neo.attention',
        messageUuid: crypto.randomUUID(),
        message: {
          type: 'user',
          parent_tool_use_id: null,
          inputKind: 'system',
          message: { role: 'user', content: `Stuck item about ${id}` },
        },
      }),
      `todo.blocked:${id}`,
      { kind: 'todo.blocked', subject, since, level: 3, latestOnly: false, repeats: true }
    );
  }

  const door = async (id: string) => {
    const session = await manager.getSessionForControl(id);
    const server = (await session!.getOperationMcpServer())!;
    const client = new Client({ name: 'report-proof', version: '1' });
    const [left, right] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(right);
    await client.connect(left);
    return async (name: string, input: object) => {
      const reply = await client.callTool({ name: 'invoke', arguments: { name, input } });
      assert(Array.isArray(reply.content) && reply.content[0]?.type === 'text');
      return JSON.parse(reply.content[0].text) as Reply;
    };
  };
  const asNeo = await door(root);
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
  const waiting = () =>
    (
      db
        .prepare(
          `SELECT json_extract(payload, '$.neoAttention.kind') || ':' ||
             json_extract(payload, '$.neoAttention.subject.id') AS item
            FROM job_queue WHERE queue = 'neo_notes' AND status = 'pending' ORDER BY item`
        )
        .all() as { item: string }[]
    ).map(({ item }) => item);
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

  assert.equal(await sweep('round that starts the helper'), '', 'Neo is not woken for handed items');
  const clones = db.prepare("SELECT id FROM sessions WHERE id LIKE 'neo:clone:%'").all() as {
    id: string;
  }[];
  assert.equal(clones.length, 1);
  const helperId = clones[0]!.id;
  evidence.given = waiting();
  assert.deepEqual(evidence.given, ['todo.blocked:chart', 'todo.blocked:copy', 'todo.blocked:retry',
    'todo.stalled:stalled',
  ]);

  const handled = { todoId: 'retry', outcome: 'handled', sentence: 'I sent the worker back.' };
  const asHelper = await door(helperId);
  for (const [name, input] of [
    ['neo.question.ask', { todoId: 'retry', text: 'Which host?', kind: 'choice', options: ['Use the current host'] }],
    ['neo.todo.remove', { todoId: 'retry', reason: 'Obsolete' }],
    ['neo.matter.outcome', { matterId: 'login', outcome: 'Done' }],
  ] as const) {
    evidence[`helper ${name}`] = await asHelper(name, input);
    assert.equal((evidence[`helper ${name}`] as Reply).code, 'forbidden', name);
  }
  evidence.neoItself = await asNeo('neo.helper.report', handled);
  assert.match(String((evidence.neoItself as Reply).reason), /^helper_only/);
  assert.deepEqual(waiting(), evidence.given);

  const registry = manager.getOperationRegistry();
  const operation = registry.get('neo.helper.report');
  assert(operation && registry.guard, 'the daemon registers the operation and the matter lock');
  const report = async (input: Reply) => {
    const caller = { source: 'mcp', role: 'neo', sessionId: root, cloneSessionId: helperId } as const;
    const ran = await executeOperation({ operation, input }, caller, registry);
    assert('value' in ran, JSON.stringify(ran));
    return ran.value.result as Reply;
  };
  const heldBy = async (matterId: string) =>
    !!(
      (await registry.get('neo.matter.read')!.execute({ matterId }, { source: 'rpc', principal: 'local' }) as Reply)
    ).heldBy;

  evidence.helperReports = await asHelper('neo.helper.report', handled);
  assert.deepEqual(evidence.helperReports, { ok: true });
  const unreceived = { todo: await asNeo('neo.todo.read', { todoId: 'copy' }), matter: await asNeo('neo.matter.read', { matterId: 'login' }) };
  evidence.neoReadsBeforeRound = { todo: unreceived.todo.helperSaid, matter: unreceived.matter.helperSaid };
  for (const reply of Object.values(unreceived))
    assert.deepEqual(reply.helperSaid, ['Helper: "Synthetic retry": I sent the worker back.']);
  assert.equal((await asHelper('neo.matter.read', { matterId: 'login' })).helperSaid, undefined);
  assert.match(String((await report(handled)).reason), /^already_reported/);
  assert.match(
    String((await report({ ...handled, todoId: 'unknown' })).reason),
    /^not_given/
  );
  evidence.afterFirst = waiting();
  assert.deepEqual(evidence.afterFirst, [
    'helper.report:retry',
    'todo.blocked:chart',
    'todo.blocked:copy',
    'todo.stalled:stalled',
  ]);
  assert.equal(await heldBy('login'), true, 'one item of login is still open');
  assert.deepEqual(
    await report({ todoId: 'copy', outcome: 'handled', sentence: 'The check passed.' }),
    { ok: true }
  );
  assert.equal(await heldBy('login'), false, 'login is free');
  assert.equal(await heldBy('charts'), true);
  assert.deepEqual(
    await report({ todoId: 'stalled', outcome: 'handled', sentence: 'The worker runs again.' }),
    { ok: true },
    'an item found by scanning is a stored row too'
  );
  assert.equal(await heldBy('release'), false);
  assert.equal(await sweep('only handled items'), '', 'handled sentences do not wake Neo');

  evidence.neoTakesBack = await asNeo('neo.todo.edit', { todoId: 'chart', title: 'Synthetic chart, edited' });
  assert.equal((evidence.neoTakesBack as Reply).ok, true);
  assert.equal(await heldBy('charts'), false);
  assert.deepEqual(
    await report({ todoId: 'chart', outcome: 'needs_neo', sentence: 'It needs a choice.' }),
    { ok: true }
  );
  const told = await sweep('round with the sentences');
  assert.match(
    told,
    /## P2[\s\S]*Helper, for you to decide: \\?"Synthetic chart, edited\\?": It needs a choice\. Original: Stuck item about chart/
  );
  assert.match(told, /## P4[\s\S]*Helper: \\?"Synthetic retry\\?": I sent the worker back\./);
  assert.match(told, /Helper: \\?"Synthetic copy\\?": The check passed\./);
  assert.match(told, /Helper: \\?"Synthetic stalled\\?": The worker runs again\./);
  assert.deepEqual(waiting(), []);
  assert.equal((await asNeo('neo.matter.read', { matterId: 'login' })).helperSaid, undefined, 'received');
  assert.equal(await sweep('nothing is sent twice'), '');
  console.log('PASS each reported item closes once and its sentence reaches Neo');
} finally {
  writeFileSync(join(run, 'evidence/neo-helper-report.json'), JSON.stringify(evidence, null, 2));
  await app.cleanup();
}
