import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { runSessionCommand } from '../../../packages/cli/src/session-cli.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { NEO_REQUEST_REPLY } from '../../../packages/daemon/src/lib/neo/request-todo.ts';
import { NeoConversationReader } from '../../../packages/daemon/src/storage/repositories/neo-conversation-reader.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const dir of ['workspace', 'bin', 'evidence']) mkdirSync(join(run, dir), { recursive: true });
copyFileSync('.claude/skills/verify/gh-stub.sh', join(run, 'bin/gh'));
process.env.PATH = join(run, 'bin') + ':' + process.env.PATH;
globalThis.fetch = (() => {
  throw new Error('External HTTP is disabled');
}) as typeof fetch;
const HOUR = 3_600_000;
const at = Date.now();
const realNow = Date.now;
let clock = at;
Date.now = () => clock;
const evidence: Record<string, unknown> = { checks: [] };
const claudeId = '00000000-0000-4000-8000-00000000b773';
const pid = 41001;
const socketPath = join(run, `${pid}.sock`);
const claudeHome = join(run, 'home/.claude');
const projects = join(claudeHome, 'projects/-fixture');
const desktop = join(
  run,
  'home/Library/Application Support/Claude/claude-code-sessions/fixture/account'
);
const transcript = join(projects, `${claudeId}.jsonl`);
for (const dir of [projects, desktop, join(claudeHome, 'sessions')])
  mkdirSync(dir, { recursive: true });
writeFileSync(transcript, '');
writeFileSync(
  join(desktop, 'local_fixture.json'),
  JSON.stringify({
    sessionId: 'local_fixture',
    cliSessionId: claudeId,
    cwd: '/fixture',
    title: 'Synthetic Desktop',
    lastActivityAt: at,
    permissionMode: 'default',
  })
);
writeFileSync(
  join(claudeHome, `sessions/${pid}.json`),
  JSON.stringify({
    sessionId: claudeId,
    pid,
    procStart: 1,
    entrypoint: 'claude-desktop',
    version: 'fixture',
    messagingSocketPath: socketPath,
    peerProtocol: 1,
    peerFeatures: ['notify_idle'],
  })
);
const agents = JSON.stringify([
  { sessionId: claudeId, pid, name: 'Synthetic Desktop', status: 'idle' },
]);
writeFileSync(
  join(run, 'bin/claude'),
  `#!/bin/sh
[ "$1" = agents ] && [ "$2" = --json ] || exit 2
printf '%s\n' '${agents}'
`,
  { mode: 0o700 }
);
for (const name of ['open', 'ps'])
  writeFileSync(join(run, 'bin', name), '#!/bin/sh\nexit 2\n', { mode: 0o700 });
const desktopInputs: { session_id: string; uuid: string; message: { content: string } }[] = [];
const peer = createServer((socket) => {
  socket.setEncoding('utf8');
  let buffer = '';
  socket.on('data', (chunk: string) => {
    buffer += chunk;
  });
  socket.on('end', () => {
    const input = JSON.parse(buffer) as typeof desktopInputs[number];
    desktopInputs.push(input);
    appendFileSync(
      transcript,
      JSON.stringify({
        type: 'user',
        uuid: input.uuid,
        timestamp: new Date(clock).toISOString(),
        message: input.message,
      }) + '\n'
    );
  });
});
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let service: ReturnType<typeof createNeoService> | undefined;
try {
  await new Promise<void>((ready, reject) => peer.once('error', reject).listen(socketPath, ready));
  chmodSync(socketPath, 0o600);
  app = await createDaemonApp({
    config: {
      ...getConfig({
        port: 0,
        host: '127.0.0.1',
        dbPath: join(run, 'data/daemon.db'),
        workspaceRoot: join(run, 'workspace'),
      }),
      disableWorktrees: true,
      disableGoalProcessing: true,
    },
    verbose: false,
  });
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  service = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
  const db = app.db.getDatabase();
  const root = 'neo:00000000-0000-4000-8000-00000000b772';
  db.prepare(
    'INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(
    root,
    'Synthetic Neo',
    'general',
    join(run, 'workspace'),
    new Date(at).toISOString(),
    new Date(at).toISOString(),
    'active',
    '{}',
    '{}'
  );
  db.prepare("INSERT INTO neo_session_bindings (session_id, kind) VALUES (?, 'neo')").run(root);
  const { todos, todoSessions } = service;
  todos.openMatter({
    id: 'ask',
    sessionId: root,
    projectId: null,
    originMessageId: null,
    title: 'Synthetic ask',
    sourcePlan: null, goal: false,
    request: 'Synthetic work',
    createdAt: at,
  });
  const worker = { adapter: 'hyperneo', id: 'synthetic-worker' };
  todos.addTodo(
    'worked',
    'ask',
    {
      title: 'worked',
      doneWhen: 'Observed',
      check: null,
      named: null,
      instruction: 'Do the synthetic step.',
      approvedAt: at,
      dependsOn: [],
    },
    at
  );
  todoSessions.bind('worked', worker, at);
  todos.updateTodo(todos.getTodo('worked')!, { state: 'doing', startedAt: at }, at);
  const registry = app.sessionManager.getOperationRegistry();
  const send = (sessionId: string, text: string) =>
    invokeOperation(registry, 'message.send', { to: root, kind: 'question', text }, {
      source: 'mcp',
      sessionId,
    });
  const requestAsks = () => todos.listOpenMatters().filter((ask) => ask.id !== 'ask');
  const title = 'Close the merged synthetic todo';
  const sent = await send('synthetic-requester', `${title}\nIts pull request merged.`);
  assert.equal((sent as { value?: { kind?: string } }).value?.kind, 'accepted', JSON.stringify(sent));
  const asks = requestAsks();
  assert.equal(asks.length, 1, 'a request from a session with no open todo is recorded');
  const [recorded] = todos.listTodos(asks[0]!.id);
  assert.equal(recorded!.title, title);
  assert.deepEqual(recorded!.named, { requestFrom: 'synthetic-requester' });
  assert.equal(asks[0]!.originMessageId, (sent as { value: { messageId: string } }).value.messageId);
  (evidence.checks as unknown[]).push({ name: 'recorded', ask: asks[0], todo: recorded });
  const snapshot = await invokeOperation(registry, 'neo.snapshot', {}, {
    source: 'mcp',
    sessionId: root,
    role: 'neo',
  });
  const snapshotNamed = Object.fromEntries(
    (snapshot as { value: { todoAsks: { todos: { id: string; named: unknown }[] }[] } }).value.todoAsks
      .flatMap((entry) => entry.todos)
      .map((todo) => [todo.id, todo.named])
  );
  assert.deepEqual(
    snapshotNamed,
    { worked: null, [recorded!.id]: { requestFrom: 'synthetic-requester' } },
    'neo.snapshot keeps the request marker on the request todo only'
  );
  (evidence.checks as unknown[]).push({ name: 'snapshot marker', named: snapshotNamed });
  const humanSnapshot = await invokeOperation(registry, 'neo.snapshot', {}, {
    source: 'rpc',
    principal: 'local',
  });
  const humanQueue = (
    humanSnapshot as { value: { humanQueue: { items: { todoId?: string }[] } } }
  ).value.humanQueue;
  assert.deepEqual(
    humanQueue.items.map((item) => item.todoId),
    ['worked'],
    "the human's queue lists the worked todo and never the request todo"
  );
  (evidence.checks as unknown[]).push({ name: 'human queue', humanQueue });
  const wakes = () =>
    (
      db
        .prepare(
          `SELECT json_extract(payload, '$.message.message.content') AS text
             FROM job_queue WHERE queue = 'mailbox'
              AND json_extract(payload, '$.to.sessionId') = ? ORDER BY created_at, rowid`
        )
        .all(root) as { text: string }[]
    )
      .map((row) => String(row.text))
      .filter((text) => text.startsWith('# Neo attention round'));
  const sweep = async (name: string, hours: number) => {
    clock = at + hours * HOUR;
    await service!.sweepPacks();
    await service!.sweepPacks();
    const told = wakes();
    (evidence.checks as unknown[]).push({ name, hours, told });
    return told;
  };
  const half = await sweep('Neo ignored it for 30 minutes', 0.5);
  const hour = await sweep('Neo still ignored it at 1 h', 1);
  assert.equal(half.length, 1, 'Neo gets one waiting list at 30 minutes');
  assert.equal(hour.length, 2, 'Neo gets one more list after another 30 minutes');
  const requestLine = `Todo "${title}" (${recorded!.id}): it is ready and the daemon cannot start it`;
  assert.ok(half[0]!.includes(requestLine), 'the first list includes the request');
  assert.ok(hour[1]!.includes(requestLine), 'the next list still includes the request');
  const mailbox = () =>
    (db.prepare("SELECT COUNT(*) AS n FROM job_queue WHERE queue = 'mailbox'").get() as { n: number }).n;
  const inbox = (sessionId: string) =>
    (
      db
        .prepare(
          `SELECT json_extract(payload, '$.origin') AS origin,
                  json_extract(payload, '$.message.message.content') AS text
             FROM job_queue WHERE queue = 'mailbox'
              AND json_extract(payload, '$.to.sessionId') = ? ORDER BY created_at, rowid`
        )
        .all(sessionId) as { origin: string; text: string }[]
    ).map((row) => ({ origin: row.origin, text: String(row.text) }));
  db.prepare(
    'INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(
    'synthetic-requester',
    'Synthetic requester',
    'general',
    join(run, 'workspace'),
    new Date(at).toISOString(),
    new Date(at).toISOString(),
    'active',
    '{}',
    '{}'
  );
  const asNeo = { source: 'mcp' as const, sessionId: root, role: 'neo' as const };
  const closed = await invokeOperation(
    registry,
    'neo.todo.done',
    { todoId: recorded!.id, reason: 'Closed the merged synthetic todo' },
    asNeo
  );
  assert.equal((closed as { value?: { ok?: boolean } }).value?.ok, true, JSON.stringify(closed));
  const deliver = async () => {
    const jobs = app!.jobQueue.dequeue(NEO_REQUEST_REPLY, 10);
    const results = [];
    for (const job of jobs) results.push(await service!.deliverRequestReply(job));
    return results;
  };
  assert.deepEqual(await deliver(), [{ kind: 'accepted' }]);
  const replies = inbox('synthetic-requester');
  assert.equal(replies.length, 1, 'closing the request sends exactly one reply to its sender');
  assert.equal(replies[0]!.origin, `session:${encodeURIComponent(root)}`);
  assert.match(
    replies[0]!.text,
    /Neo closed your request "Close the merged synthetic todo" as done: Closed the merged synthetic todo/
  );
  const conversationId = new NeoRepository(db).conversationId()!;
  const page = await new NeoConversationReader(db).read({ conversationId, limit: 100 });
  const answers = page.items.filter(
    (item) =>
      item.role === 'session' &&
      item.message.toSession === 'synthetic-requester' &&
      item.message.fromSession === root
  );
  assert.equal(answers.length, 1, "Neo's conversation holds exactly one outbound answer");
  const humanAnswers = (
    await new NeoConversationReader(db).read({ conversationId, limit: 100 }, true)
  ).items.filter((item) => item.role === 'session');
  assert.equal(humanAnswers.length, 0, 'the human view shows no session-to-session row');
  (evidence.checks as unknown[]).push({
    name: 'Neo closed it',
    closed,
    replies,
    answers,
    humanAnswers,
  });
  const again = await invokeOperation(
    registry,
    'neo.todo.remove',
    { todoId: recorded!.id, reason: 'Retire it' },
    asNeo
  );
  assert.deepEqual(await deliver(), [], 'retiring a closed request queues no second reply');
  assert.equal(inbox('synthetic-requester').length, 1, 'retiring a closed request sends no second reply');
  (evidence.checks as unknown[]).push({ name: 'retired after close', again });
  clock += 11 * 60_000;
  const queued = mailbox();
  const repeat = await send('synthetic-requester', `${title}\nIts pull request merged.`);
  assert.equal((repeat as { value?: { kind?: string } }).value?.kind, 'rejected', JSON.stringify(repeat));
  assert.equal(mailbox(), queued, 'a repeat of a closed request queues no wake');
  assert.equal(todos.listTodos(asks[0]!.id).length, 1);
  (evidence.checks as unknown[]).push({ name: 'repeat after close', repeat, mailbox: mailbox() });
  const lost = 'Close the other synthetic todo';
  assert.equal(
    ((await send('gone-requester', lost)) as { value?: { kind?: string } }).value?.kind,
    'accepted'
  );
  const lostAsk = requestAsks().find((ask) => ask.title === lost)!;
  const [lostTodo] = todos.listTodos(lostAsk.id);
  const failed = await invokeOperation(
    registry,
    'neo.todo.remove',
    { todoId: lostTodo!.id, reason: 'Not needed' },
    asNeo
  );
  assert.equal((failed as { value?: { ok?: boolean } }).value?.ok, true, JSON.stringify(failed));
  assert.deepEqual(await deliver(), [{ kind: 'rejected' }]);
  const told = (
    db
      .prepare(
        `SELECT json_extract(payload, '$.message.message.content') AS text
           FROM job_queue WHERE queue = 'mailbox' AND json_extract(payload, '$.to.sessionId') = ?`
      )
      .all(root) as { text: string }[]
  ).filter((row) => String(row.text).includes('did not reach session gone-requester'));
  assert.equal(told.length, 1, 'Neo is woken with the failed answer');
  (evidence.checks as unknown[]).push({ name: 'reply to an unknown session fails visibly', failed });
  const allAsks = () =>
    (db.prepare('SELECT COUNT(*) AS n FROM neo_matters').get() as { n: number }).n;
  const asksBefore = allAsks();
  const reported = await send('synthetic-worker', 'Which synthetic region should I use?');
  assert.equal((reported as { value?: { kind?: string } }).value?.kind, 'accepted');
  assert.equal(allAsks(), asksBefore, "a worker's own report records no request todo");
  const delivered = (text: string) =>
    (
      db
        .prepare(
          `SELECT json_extract(payload, '$.message.message.content') AS text
             FROM job_queue WHERE queue = 'mailbox' AND json_extract(payload, '$.to.sessionId') = ?`
        )
        .all(root) as { text: string }[]
    )
      .map((row) => String(row.text))
      .filter((content) => content.startsWith('<session-message') && content.includes(text));
  const report = delivered('Which synthetic region should I use?');
  assert.equal(report.length, 1);
  assert.doesNotMatch(report[0]!, / ask="/, "a worker's own report carries no ask");
  const split = 'Label the synthetic pull request';
  await send('synthetic-requester', split);
  const splitAsk = requestAsks().find((ask) => ask.title === split)!;
  const [envelope] = delivered(split);
  const named = envelope!.match(/^<session-message from-session="synthetic-requester" ask="([^"]+)"/)?.[1];
  assert.equal(named, splitAsk.id, 'the delivered request names its recorded ask');
  const filed = await invokeOperation(
    registry,
    'neo.todo.add',
    withTodoOperationWork('neo.todo.add', {
      askId: named,
      title: 'Add the synthetic label',
      check: { pack: 'core', kind: 'evidence', params: {} },
      instruction: 'Add the synthetic label.',
      plan: false,
      after: [],
    }),
    asNeo
  );
  assert.equal((filed as { kind?: string }).kind, 'completed', JSON.stringify(filed));
  assert.equal((filed as { value?: { ok?: boolean } }).value?.ok, false, JSON.stringify(filed));
  assert.deepEqual(todos.listTodos(splitAsk.id).map((todo) => todo.title), [split]);
  (evidence.checks as unknown[]).push({ name: 'request cannot accept work', envelope, report, filed });
  const enqueueReply = (todoId: string, deferred = 0) =>
    app!.jobQueue.enqueue({
      queue: NEO_REQUEST_REPLY,
      payload: { todoId, from: root, to: 'synthetic-requester', text: todoId, deferred },
    });
  for (let i = 0; i < 6; i++) enqueueReply(`Synthetic reply ${i}`);
  assert.deepEqual(await deliver(), Array.from({ length: 6 }, () => ({ kind: 'accepted' })));
  enqueueReply('Retry this reply', 9);
  assert.deepEqual(await deliver(), [{ kind: 'deferred' }]);
  enqueueReply('Give up on this reply', 10);
  assert.deepEqual(await deliver(), [{ kind: 'rejected' }]);
  const delay = 10 * 60_000;
  const pending = app.jobQueue.listJobs({ queue: NEO_REQUEST_REPLY, status: 'pending' });
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.payload.deferred, 10);
  assert.equal(pending[0]!.runAt, clock + delay);
  const capNotice = inbox(root).filter((entry) =>
    entry.text.includes('request todo Give up on this reply did not reach session synthetic-requester')
  );
  assert.equal(capNotice.length, 1);
  assert.match(capNotice[0]!.text, /rate_limited:/);
  const retriedReplies = () =>
    inbox('synthetic-requester').filter((entry) => entry.text.includes('Retry this reply'));
  assert.equal(retriedReplies().length, 0);
  clock += delay - 1;
  assert.deepEqual(await deliver(), []);
  clock += 1;
  assert.deepEqual(await deliver(), [{ kind: 'accepted' }]);
  const retried = retriedReplies();
  assert.equal(retried.length, 1);
  evidence.rateLimit = { delay, deferred: pending[0]!.payload.deferred, capNotice, retried };
  console.log(`Rate limit delay_ms=${delay} retried_replies=${retried.length} cap_notices=${capNotice.length}`);
  const desktopTitle = 'Answer the synthetic Desktop request';
  const desktopSender = 'claude-desktop:local_fixture';
  assert.equal(
    await runSessionCommand(['send', root, '--kind', 'question', desktopTitle], {
      CLAUDE_CODE_SESSION_ID: claudeId,
    }),
    0
  );
  const desktopAsk = requestAsks().find((ask) => ask.title === desktopTitle)!;
  const [desktopTodo] = todos.listTodos(desktopAsk.id);
  const desktopEnvelope = inbox(root).find((entry) => entry.text.includes(desktopTitle))?.text;
  evidence.desktopAddress = { requestFrom: desktopTodo?.named?.requestFrom, envelope: desktopEnvelope };
  assert.equal(desktopTodo?.named?.requestFrom, desktopSender);
  assert.ok(desktopEnvelope?.startsWith(`<session-message from-session="${desktopSender}"`));
  const desktopClosed = await invokeOperation(
    registry,
    'neo.todo.done',
    { todoId: desktopTodo!.id, reason: 'Synthetic reply' },
    asNeo
  );
  assert.equal((desktopClosed as { value?: { ok?: boolean } }).value?.ok, true);
  const desktopResult = await deliver();
  evidence.desktop = { result: desktopResult, inputs: desktopInputs };
  assert.deepEqual(desktopResult, [{ kind: 'accepted' }], JSON.stringify(inbox(root).slice(-1)));
  await app.jobProcessor.tick();
  await app.jobProcessor.stop();
  assert.equal(
    desktopInputs.length,
    1,
    JSON.stringify(app.jobQueue.listJobs({ queue: 'worker_input' }))
  );
  assert.equal(desktopInputs[0]!.session_id, claudeId);
  assert.match(
    desktopInputs[0]!.message.content,
    /Neo closed your request "Answer the synthetic Desktop request" as done: Synthetic reply/
  );
  const desktopFailures = inbox(root).filter((entry) =>
    entry.text.includes(`did not reach session ${desktopSender}`)
  );
  assert.equal(desktopFailures.length, 0);
  console.log(`Desktop replies=${desktopInputs.length} failures=${desktopFailures.length}`);
  evidence.passed = true;
  console.log(
    `PASS request_todos=1 wakes_at_30m=${half.length} wakes_at_1h=${hour.length} replies=${replies.length} answers=${answers.length} human_answers=${humanAnswers.length} reply_failed=woke_neo closed_repeat=rejected snapshot_marker=request_only human_queue=no_request envelope_ask=request_only work_on_request_ask=refused`
  );
} catch (error) {
  evidence.error = String(error);
  throw error;
} finally {
  await service?.dispose();
  await app?.cleanup();
  await new Promise<void>((done) => peer.close(() => done()));
  Date.now = realNow;
  writeFileSync(join(run, 'evidence/neo-request-todo.json'), JSON.stringify(evidence, null, 2));
}
