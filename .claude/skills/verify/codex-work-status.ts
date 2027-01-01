import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { open } from 'node:fs/promises';
import { readOpenCodexTurn } from '../../../packages/daemon/src/lib/drivers/codex-desktop-adapter.ts';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { NeoAttentionEvent } from '../../../packages/daemon/src/lib/neo/attention/decide.ts';
import type { NeoAttentionOutcome } from '../../../packages/daemon/src/lib/neo/attention/tell.ts';
import { neoSessionKey, type NeoSessionNotice } from '../../../packages/daemon/src/lib/neo/session-watch.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { workSessionWrites } from '../../../packages/daemon/src/storage/repositories/work-session-repository.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { createNeoOperations, createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
const watch = process.argv.includes('--watch');
const refuseStop = process.argv.includes('--refuse-stop');
const raceStop = process.argv.includes('--race-stop');
const confirmStop = raceStop || process.argv.includes('--confirm-stop');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
const codex = join(run, 'home/.codex');
for (const dir of ['data', 'bin', 'evidence', 'workspace', 'home/.codex/app-server-control'])
  mkdirSync(join(run, dir), { recursive: true });
writeFileSync(join(run, 'bin/ps'), '#!/bin/sh\n', { mode: 0o700 });
writeFileSync(join(run, 'bin/open'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
writeFileSync(
  join(run, 'rollout.jsonl'),
  [
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
    {
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        output: 'Synthetic tool output: "雪"\n'.repeat(1024),
      },
    },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n'
);
const largeTurn = process.argv.includes('--large-turn');
if (largeTurn) {
  const path = join(run, 'rollout.jsonl');
  const file = await open(path, 'w');
  const row = '{"type":"response_item","payload":{"text":""}}\n';
  const block = row.replace('""', '"' + 'x'.repeat(8192 - row.length) + '"').repeat(128);
  for (let i = 0; i < 358; i++) await file.writeFile(block);
  await file.writeFile('{"type":"event_msg","payload":{"type":"task_started","turn_id":"turn-1"}}\n');
  for (let i = 0; i < 5; i++) await file.writeFile(block);
  await file.close();

  const prototype = Object.getPrototypeOf(file);
  const read = prototype.read;
  let bytes = 0;
  prototype.read = async function (...args: unknown[]) {
    const result = await read.apply(this, args);
    bytes += result.bytesRead;
    return result;
  };
  try {
    const start = performance.now();
    assert.equal(await readOpenCodexTurn(path), 'turn-1');
    console.log(JSON.stringify({ elapsedMs: performance.now() - start, bytes }));
    assert(bytes > 5 * 1024 * 1024 && bytes <= 6 * 1024 * 1024);
  } finally {
    prototype.read = read;
  }
}
const startedAt = Date.now();
const THREAD_TIME = watch ? startedAt - 5 * 60_000 : 1_000;
const state = new Database(join(codex, 'state_5.sqlite'));
state.exec(`CREATE TABLE threads (id TEXT, name TEXT, title TEXT, first_user_message TEXT, cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT, approval_mode TEXT);
CREATE TABLE projects (id TEXT, name TEXT, updated_at_ms INTEGER);
CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT);`);
state
  .prepare("INSERT INTO threads VALUES ('synthetic', 'Synthetic', '', '', ?, 'desktop', 0, ?, ?, 'never')")
  .run(join(run, 'workspace'), THREAD_TIME, join(run, 'rollout.jsonl'));
const batch = process.argv.includes('--batch');
if (batch) {
  state.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<8000)
    INSERT INTO projects SELECT 'p'||i, 'Project '||i, i FROM n;
    INSERT INTO project_roots SELECT id, 0, id FROM projects;
    CREATE UNIQUE INDEX thread_id ON threads(id);
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
    INSERT INTO threads SELECT 't'||i, 'Thread '||i, '', '', 'p1', 'desktop', 1, i, '', 'never' FROM n;`);
}
state.close();

type Status = { type: string; activeFlags?: string[] };
let status: Status = { type: 'active', activeFlags: ['waitingOnUserInput'] };
let turn = { id: 'turn-1', status: 'inProgress' };
let holdResume = true;
const held: (() => void)[] = [];
const traffic: { from: string; method?: string; params?: unknown }[] = [];
const sockets: WebSocket[] = [];
let observer: WebSocket;
let confirmStopped: (() => Promise<unknown>) | undefined;
const http = createServer();
const peer = new WebSocketServer({ server: http });
peer.on('connection', (socket) => {
  sockets.push(socket);
  socket.on('message', async (bytes) => {
    const request = JSON.parse(String(bytes));
    traffic.push({ from: 'daemon', method: request.method, params: request.params });
    if (request.method === 'thread/loaded/list') observer = socket;
    if (request.id === undefined) return;
    if (request.method === 'turn/interrupt' && refuseStop) {
      socket.send(JSON.stringify({
        id: request.id, error: { code: -32000, message: 'Synthetic stop refusal' },
      }));
      return;
    }
    if (request.method === 'turn/interrupt' && confirmStop) {
      turn = { id: 'turn-1', status: 'completed' };
      edge({ type: 'idle' });
      await confirmStopped?.();
    }
    const answer = () => {
      const result =
        request.method === 'thread/loaded/list'
          ? { data: ['synthetic'], nextCursor: null }
          : request.method === 'thread/resume'
            ? { thread: { id: 'synthetic', status, turns: [turn] } }
            : request.method === 'thread/unsubscribe'
              ? { status: 'unsubscribed' }
              : {};
      socket.send(JSON.stringify({ id: request.id, result }));
    };
    if (request.method === 'thread/resume' && holdResume) held.push(answer);
    else answer();
  });
});
await new Promise<void>((done) =>
  http.listen(join(codex, 'app-server-control/app-server-control.sock'), done)
);

async function until<T>(what: string, read: () => Promise<T>, ok: (value: T) => boolean, ms = 10_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(value)}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}
const edge = (next: Status) => {
  status = next;
  traffic.push({ from: 'codex', method: 'thread/status/changed', params: next });
  observer.send(
    JSON.stringify({ method: 'thread/status/changed', params: { threadId: 'synthetic', status: next } })
  );
};

const ask = (id: number, command: string) =>
  observer.send(JSON.stringify({
    id,
    method: 'item/commandExecution/requestApproval',
    params: { threadId: 'synthetic', turnId: turn.id, command },
  }));
const resolvePrompt = (requestId: number) =>
  observer.send(JSON.stringify({
    method: 'serverRequest/resolved',
    params: { threadId: 'synthetic', requestId },
  }));

let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let service: ReturnType<typeof createNeoService> | undefined;
const reads: { step: string; status?: unknown; find?: unknown }[] = [];
const wakes: { event?: NeoAttentionEvent; outcome?: NeoAttentionOutcome; relay?: unknown }[] = [];
const notices: NeoSessionNotice[] = [];
async function verify() {
  app = await createDaemonApp({
    config: {
      ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }),
      disableGoalProcessing: true,
      disableWorktrees: true,
    },
    verbose: false,
  });
  await app.jobProcessor.stop();
  const hub = new MessageHub({ defaultSessionId: 'global' });
  const socket = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${app.server.port}/ws`,
    autoReconnect: false,
    createSocket: (url) => createLocalSocket(url),
  });
  hub.registerTransport(socket);
  await socket.connect();
  type Question = { id: string; at: number; wait: number; text: string; actions: string[]; answerInApp: true };
  type Detail = { ok: boolean; reason?: string; value?: { status: string; waitingFor?: string; turnQuestion?: Question } };
  type Place = { work: { ref: { id: string }; title: string; status: string; lastActivityAt: number }[] };
  type Groups = { places?: Place[]; value?: { places: Place[] } };
  const ref = { adapter: 'codex-desktop', id: 'synthetic' };
  if (batch || largeTurn) {
    const detail = await hub.request<Detail>('operation.invoke', { name: 'work.status', input: { ref } });
    assert.equal(detail.reason, 'busy', JSON.stringify(detail));
    if (largeTurn) {
      await socket.close();
      console.log('PASS: work.status reported busy for the open turn during resume');
      return;
    }
    const start = performance.now();
    const reader = app.db;
    const ids = Array.from({ length: 80 }, (_, i) => 't' + (i + 1));
    const results = await Promise.all(ids.map(id => reader.readCodexThreadAsync(join(codex, 'state_5.sqlite'), id)));
    const elapsedMs = performance.now() - start;
    assert.deepEqual(results.map(row => row?.thread.id), ids);
    assert(results.every(row => row?.roots.length === 8000));
    const rootLists = new Set(results.map(row => row?.roots)).size;
    console.log(JSON.stringify({ elapsedMs, rootLists, threads: ids.length }));
    await socket.close();
    assert.equal(rootLists, 1);
    console.log('PASS: status stayed busy during resume and all threads shared one project list');
    return;
  }
  const read = (step: string) => async () => {
    const detail = await hub.request<Detail>('operation.invoke', { name: 'work.status', input: { ref } });
    const groups = await hub.request<Groups>('operation.invoke', {
      name: 'work.find',
      input: { adapters: ['codex-desktop'], includeClosed: true, localOnly: true },
    });
    const row = (groups.value?.places ?? groups.places ?? []).flatMap((group) => group.work).find((work) => work.ref.id === 'synthetic');
    const entry = { step, status: detail, find: row ?? groups };
    reads.push(entry);
    return { detail, row };
  };
  const statusOf = ({ detail }: { detail: Detail }) =>
    detail.ok ? detail.value?.status : detail.reason;
  confirmStopped = () => until('settled stopped turn', read('stop confirmed'), (value) => statusOf(value) === 'done');

  const daemon = app;
  const db = daemon.db.getDatabase();
  const recipient = 'synthetic-neo';
  const now = new Date().toISOString();
  await daemon.db.createSession({
    id: recipient,
    title: 'Neo',
    workspacePath: join(run, 'workspace'),
    createdAt: now,
    lastActiveAt: now,
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: {},
  } as never);
  new NeoRepository(db).reserveBinding({ sessionId: recipient, projectId: null, kind: 'neo' });
  const neo = service = createNeoService(daemon.db, daemon.sessionManager, daemon.messageHub, daemon.internalEventBus);
  const store = new NeoAskTodoRepository(db);
  const key = neoSessionKey(ref);

  await until('a held connect-time resume', async () => held.length, (count) => count > 0);
  const unconfirmed = await read('resume held')();
  assert.equal(statusOf(unconfirmed), 'busy', 'an open turn with no settled live fact refuses busy');
  assert.equal(unconfirmed.detail.value?.turnQuestion, undefined);
  assert.equal(unconfirmed.row?.status, 'running', 'the listing reads running while reconciliation is pending');
  if (watch) {
    hub.onEvent<NeoSessionNotice>('neo.session.notice', (notice) => {
      if (notice.key === key) notices.push(notice);
    });
    await neo.refreshDriverWork();
    assert.equal(neo.sessionNotices.length, 0, 'baseline emits no notice');
  }

  holdResume = false;
  for (const answer of held.splice(0)) answer();
  const waiting = await until('a settled wait', read('wait settled'), (value) => statusOf(value) === 'needs_you');
  assert.equal(waiting.row?.status, 'needs_you');
  assert(waiting.row!.lastActivityAt > THREAD_TIME, 'a changed listing moves lastActivityAt');
  assert.equal(waiting.detail.value?.waitingFor, 'Codex is waiting for you in the app.');
  const initial = waiting.detail.value?.turnQuestion;
  assert.deepEqual(initial, {
    id: 'codex-wait:turn-1',
    at: initial?.at,
    wait: 0,
    text: 'Codex is waiting for you in the app.',
    actions: [],
    answerInApp: true,
  });
  assert(initial && initial.at >= startedAt && initial.at <= Date.now(), 'at is daemon milliseconds');

  if (watch) {
    ask(9100, 'first approval');
    await until('first approval', read('watch A'), (value) =>
      value.detail.value?.waitingFor === 'Approve command: first approval'
    );
    await neo.refreshDriverWork();
    await until('the first watcher notice over RPC', async () => notices.length, (count) => count === 1);
    assert.deepEqual(notices[0].question, initial);

    resolvePrompt(9100);
    ask(9101, 'second approval');
    const next = await until('second approval', read('watch B'), (value) =>
      value.detail.value?.waitingFor === 'Approve command: second approval'
    );
    const question = next.detail.value!.turnQuestion!;
    assert.equal(question.id, initial.id);
    assert(question.wait > initial.wait);
    assert(next.row!.lastActivityAt > waiting.row!.lastActivityAt);
    await neo.refreshDriverWork();
    assert.equal(neo.sessionNotices.length, 2, 'a new wait in the same turn produces a second notice without an intervening clear');
    await until('the second watcher notice over RPC', async () => notices.length, (count) => count === 2);
    assert.deepEqual(notices[1].question, question);
    await neo.refreshDriverWork();
    assert.equal(neo.sessionNotices.length, 2, 'an unchanged wait produces no additional notice');

    const relay = await invokeOperation(createOperationRegistry(createNeoOperations(neo)), 'neo.question.ask', {
      kind: 'relay', session: key, text: 'Review the current Codex approval', options: [],
    }, { source: 'mcp', sessionId: recipient, role: 'neo' });
    wakes.push({ relay });
    assert(relay.kind === 'completed');
    const result = relay.value as { ok: boolean; question?: { id: string } };
    assert(result.ok && result.question, JSON.stringify(result));
    assert.equal(store.getQuestion(result.question.id)?.state, 'open');
    await socket.close();
    console.log(`PASS: ${notices.length} watcher notices over RPC, waits ${initial.wait} and ${question.wait}; relay opened a card.`);
    return;
  }
  const todoSessions = new NeoTodoSessionRepository(db);
  const askId = crypto.randomUUID();
  store.openMatter({
    id: askId, sessionId: recipient, projectId: null, originMessageId: null,
    title: 'Follow Codex', request: 'Follow Codex', createdAt: Date.now(),
  });
  const todo = store.addTodo(crypto.randomUUID(), askId, {
    title: 'Follow Codex', doneWhen: 'Done', instruction: 'Follow Codex', check: null, named: null, approvedAt: 1,
  }, Date.now());
  const anchor = initial.at + 1;
  todoSessions.bind(todo.id, ref, anchor);
  todoSessions.recordStartedAt(todo.id, anchor);
  store.updateTodo(todo, { state: 'doing', startedAt: anchor }, anchor);
  const registry = createOperationRegistry(createNeoOperations(neo));
  const relayPrompt = (text = 'Review the current Codex prompt', target: { todoId: string } | { session: string } = { todoId: todo.id }) => invokeOperation(registry, 'neo.question.ask', {
    kind: 'relay', ...target, text, options: [],
  }, { source: 'mcp', sessionId: recipient, role: 'neo' });
  const relayRefusal = async (operation: ReturnType<typeof relayPrompt>, reason: RegExp) => {
    const relay = await operation;
    wakes.push({ relay });
    assert(relay.kind === 'completed');
    assert.match((relay.value as { reason?: string }).reason ?? '', reason);
  };
  const driverOperations = daemon.sessionManager.getOperationRegistry();
  let pauseStatus: (() => Promise<void>) | undefined;
  const replacement = { ...ref, id: 'replacement' };
  let pendingAtStart: unknown;
  daemon.sessionManager.setOperationRegistryProvider(() => createOperationRegistry(
    driverOperations.entries.map((op) => {
      if (op.name === 'work.status') return {
        ...op,
        execute: async (input, caller) => {
          const pause = pauseStatus;
          pauseStatus = undefined;
          await pause?.();
          return op.execute(input, caller);
        },
      };
      if (confirmStop && op.name === 'work.start') return {
        ...op,
        execute: async () => {
          pendingAtStart = todoSessions.readNudge(todo.id)?.workerQuestion ?? null;
          return {
            ok: true,
            value: {
              ref: replacement, status: 'running', title: 'Replacement', archived: false,
              place: { machine: 'local', name: 'Replacement' }, lastActivityAt: Date.now(),
            },
          };
        },
      };
      return op;
    })
  ));
  const attention = neo.attention;
  let recipientAvailable = true;
  let failAfterHandoff = false;
  const defaultSessionId = neo.defaultSessionId.bind(neo);
  Object.defineProperty(neo, 'defaultSessionId', {
    value: () => recipientAvailable ? defaultSessionId() : undefined,
  });
  let cardId: string | undefined;
  Object.defineProperty(neo, 'attention', {
    value: async (...args: Parameters<typeof attention>) => {
      const outcome = await attention(...args);
      const [event] = args;
      if (event.kind !== 'turn.report' || event.subject.id !== todo.id || !event.facts.question)
        return outcome;
      wakes.push({ event, outcome });
      if (failAfterHandoff) {
        failAfterHandoff = false;
        throw new Error('Synthetic interruption after mailbox handoff');
      }
      if ('told' in outcome && !cardId) {
        const relay = await invokeOperation(registry, 'neo.question.ask', {
          kind: 'relay', todoId: todo.id, text: 'Review the Codex prompt', options: [],
        }, { source: 'mcp', sessionId: recipient, role: 'neo' });
        wakes.push({ relay });
        if (relay.kind === 'completed') {
          const value = relay.value as { ok: boolean; question?: { id: string } };
          if (value.ok) cardId = value.question?.id;
        }
      }
      return outcome;
    },
  });
  const mailbox = () => daemon.db.getJobQueueRepo()
    .listActiveByPayload('mailbox', { 'to.sessionId': recipient })
    .filter((job) => String(job.payload.message.message.content).includes('paused on a native prompt'));
  await neo.refreshDriverWork();
  assert.equal(mailbox().length, 1, 'Neo hears the first wait even when it predates the todo anchor');
  assert(cardId && store.getQuestion(cardId)?.state === 'open', 'Neo can relay as soon as the wake is queued');
  assert.equal(todoSessions.readNudge(todo.id)?.turnQuestionWake, undefined);

  const command = `bun test ${'x'.repeat(300)}`;
  ask(9001, command);
  const prompted = await until(
    'the recorded prompt',
    read('prompt recorded'),
    (value) => value.detail.value?.waitingFor !== 'Codex is waiting for you in the app.'
  );
  assert.equal(prompted.detail.value?.waitingFor, `Approve command: ${command}`.slice(0, 200));
  assert.deepEqual(prompted.detail.value?.turnQuestion, initial);

  const connections = sockets.length;
  sockets.at(-1)!.terminate();
  await until('a new connection', async () => sockets.length, (count) => count > connections);
  await until('the reconnect settled', read('reconnect'), (value) => statusOf(value) === 'needs_you');
  ask(9002, 'interleaved');
  resolvePrompt(9002);
  ask(9001, command);
  const replayed = await until(
    'the original prompt is replayed',
    read('prompt replayed'),
    (value) => value.detail.value?.waitingFor === prompted.detail.value?.waitingFor
  );
  assert.deepEqual(replayed.detail.value?.turnQuestion, initial);

  ask(9003, 'overlap');
  resolvePrompt(9001);
  const overlap = await until(
    'the overlapping prompt',
    read('overlapping prompt'),
    (value) => value.detail.value?.waitingFor === 'Approve command: overlap'
  );
  assert.deepEqual(overlap.detail.value?.turnQuestion, initial);
  resolvePrompt(9003);
  ask(9004, 'next');
  resolvePrompt(9004);
  ask(9005, 'latest');
  const latest = await until(
    'the latest prompt without a status edge',
    read('latest boundary'),
    (value) => value.detail.value?.waitingFor === 'Approve command: latest'
  );
  const latestQuestion = latest.detail.value?.turnQuestion;
  assert.equal(latestQuestion?.id, initial.id);
  assert(latestQuestion && latestQuestion.wait > initial.wait);
  assert(latest.row!.lastActivityAt > overlap.row!.lastActivityAt);
  const { title, status: syncedStatus, lastActivityAt } = latest.row!;
  await daemon.db.gateway.call(workSessionWrites, 'saveSessions', [
    { ...ref, name: title, status: syncedStatus, lastActivityAt },
  ], Date.now());
  await neo.refreshDriverWork();
  assert.equal(mailbox().length, 1, 'the open native prompt card covers the later boundary');
  assert.equal(store.getQuestion(cardId)?.state, 'open');
  assert.equal(new Set(wakes.flatMap(({ event }) => event ? [event.facts.wakeKey] : [])).size, 2);
  const covered = wakes.at(-1);
  assert.deepEqual(covered?.outcome, { dropped: 'covered by card' });
  assert.equal(covered?.event?.facts.wakeKey, `${initial.id}:${latestQuestion.wait}`);
  assert.equal(covered?.event?.facts.cardWaitProgress, undefined);
  assert.deepEqual(todoSessions.readNudge(todo.id)?.turnQuestionWake, covered?.event);
  const reused = await relayPrompt('A different description of the same Codex wait');
  wakes.push({ relay: reused });
  assert.equal(reused.kind, 'completed');
  assert.deepEqual(
    (reused.value as { question?: unknown }).question,
    store.getQuestion(cardId),
    'a reworded relay returns the original card unchanged'
  );

  resolvePrompt(9005);
  ask(9015, 'newer while covered');
  const newer = await until(
    'a newer boundary while the wake is held',
    read('newer boundary while covered'),
    (value) => value.detail.value?.waitingFor === 'Approve command: newer while covered'
  );
  const newerQuestion = newer.detail.value?.turnQuestion;
  assert(newerQuestion && newerQuestion.id === latestQuestion.id && newerQuestion.wait > latestQuestion.wait);
  const attempts = wakes.length;
  await neo.refreshDriverWork();
  assert(wakes.length > attempts);
  assert.deepEqual(wakes.at(-1), covered, 'a later stamp keeps replaying the stored event while the card covers it');
  assert.equal(mailbox().length, 1);

  const acknowledged = await hub.request<{ ok: boolean }>('operation.invoke', {
    name: 'neo.question.answer',
    input: { questionId: cardId, answer: ['I answered in the app'] },
  });
  assert(acknowledged.ok, JSON.stringify(acknowledged));
  assert.equal(store.getQuestion(cardId)?.state, 'answered');
  const beforeAcknowledgedRefresh = wakes.length;
  await neo.refreshDriverWork();
  const released = wakes[beforeAcknowledgedRefresh];
  assert(released?.outcome && 'told' in released.outcome);
  assert.deepEqual(released.event, covered?.event, 'acknowledgment releases the held wake on the unchanged worker row');
  await neo.refreshDriverWork();
  assert.equal(mailbox().length, 3, 'the newer boundary gets its own wake after the held event is delivered');
  assert.equal(wakes.at(-1)?.event?.facts.wakeKey, `${newerQuestion.id}:${newerQuestion.wait}`);

  const drained = () => until(
    'the observed prompt resolves while Codex still waits',
    read('prompt drained'),
    (value) => value.detail.value?.waitingFor === initial.text
  );
  resolvePrompt(9015);
  await drained();
  holdResume = true;
  edge({ type: 'active', activeFlags: ['waitingOnApproval'] });
  await until('a held reattach', async () => held.length, (count) => count > 0);
  assert.equal(statusOf(await read('reattach held')()), 'busy');
  await relayRefusal(relayPrompt(), /^worker_status_unavailable:/);
  holdResume = false;
  for (const answer of held.splice(0)) answer();
  await until('the reattach settled', read('reattached waiting'), (value) => statusOf(value) === 'needs_you');
  pauseStatus = async () => {
    throw new Error('Synthetic worker status failure');
  };
  await relayRefusal(relayPrompt(), /^worker_status_unavailable:/);
  const reopened = await relayPrompt();
  wakes.push({ relay: reopened });
  assert.equal(reopened.kind, 'completed');
  const nextCard = (reopened.value as { question?: { id: string } }).question;
  assert(nextCard && nextCard.id !== cardId, 'busy and failed reads keep the stage available for a new card');
  const answered = await hub.request<{ ok: boolean }>('operation.invoke', {
    name: 'neo.question.answer',
    input: { questionId: nextCard.id, answer: ['I answered in the app'] },
  });
  assert(answered.ok, JSON.stringify(answered));
  ask(9006, 'first in new attachment');
  const reattached = await until(
    'the first prompt in the new attachment',
    read('prompt after reattach'),
    (value) => value.detail.value?.waitingFor === 'Approve command: first in new attachment'
  );
  assert.deepEqual(reattached.detail.value?.turnQuestion, newerQuestion);

  resolvePrompt(9006);
  await drained();
  const nextConnection = sockets.length;
  sockets.at(-1)!.terminate();
  await until('a second reconnect', async () => sockets.length, (count) => count > nextConnection);
  const retained = await until('the second reconnect settled', read('retained stamp'), (value) => statusOf(value) === 'needs_you');
  assert.deepEqual(retained.detail.value?.turnQuestion, newerQuestion);
  ask(9007, 'first after reconnect');
  const reconnected = await until(
    'the first prompt after reconnect',
    read('prompt after reconnect'),
    (value) => value.detail.value?.waitingFor === 'Approve command: first after reconnect'
  );
  assert.deepEqual(reconnected.detail.value?.turnQuestion, newerQuestion);

  edge({ type: 'active', activeFlags: [] });
  const cleared = await until('a settled running turn', read('wait cleared'), (value) => statusOf(value) === 'running');
  assert.equal(cleared.detail.value?.turnQuestion, undefined);
  edge({ type: 'active', activeFlags: ['waitingOnUserInput'] });
  const nextWait = await until('another settled wait', read('wait after running'), (value) => statusOf(value) === 'needs_you');
  assert.equal(nextWait.detail.value?.turnQuestion?.id, initial.id);
  assert(nextWait.detail.value!.turnQuestion!.wait > newerQuestion.wait);

  recipientAvailable = false;
  const runningAt = Date.now();
  const saveSync = (status: string, lastActivityAt: number) => daemon.db.gateway.call(
    workSessionWrites, 'saveSessions', [{ ...ref, name: title, status, lastActivityAt }], Date.now()
  );
  await saveSync('running', runningAt);
  await neo.refreshDriverWork();
  const unavailable = wakes.at(-1);
  assert.deepEqual(unavailable?.outcome, { dropped: 'no_session' });
  assert.equal(todoSessions.readNudge(todo.id)?.since, runningAt, 'the ladder started a fresh incident');
  const unavailableAttempts = wakes.length;
  await neo.refreshDriverWork();
  assert(wakes.length > unavailableAttempts, 'the unchanged row retries while Neo is still unavailable');
  assert.deepEqual(wakes.at(-1), unavailable);
  recipientAvailable = true;
  failAfterHandoff = true;
  await neo.refreshDriverWork();
  const delivered = wakes.at(-1);
  assert.deepEqual(delivered?.event, unavailable?.event, 'the new ladder incident preserves the original wake');
  assert.equal(mailbox().length, 4);
  await neo.refreshDriverWork();
  assert.deepEqual(wakes.at(-1), delivered, 'retry after handoff uses the same mailbox identity');
  assert.equal(mailbox().length, 4, 'the mailbox deduplicates that retry');

  edge({ type: 'active', activeFlags: [] });
  await until('running before the socket drops', read('running before drop'), (value) => statusOf(value) === 'running');
  if (!confirmStop) {
    edge({ type: 'active', activeFlags: ['waitingOnUserInput'] });
    const pending = await until('a wait to end before relay', read('wait before delayed relay'), (value) => statusOf(value) === 'needs_you');
    recipientAvailable = false;
    await saveSync('needs_you', pending.row!.lastActivityAt);
    await neo.refreshDriverWork();
    assert.deepEqual(wakes.at(-1)?.outcome, { dropped: 'no_session' });
    store.updateTodo(store.getTodo(todo.id)!, {
      state: 'blocked', blockedBy: 'worker', blockedReason: 'Waiting on its worker.',
    }, Date.now());

    const sourceRead = Promise.withResolvers<void>();
    const releaseSource = Promise.withResolvers<void>();
    const readSource = neo.readQuestionSource.bind(neo);
    neo.readQuestionSource = async (worker) => {
      const source = await readSource(worker);
      sourceRead.resolve();
      await releaseSource.promise;
      return source;
    };
    const lateRelay = relayPrompt();
    await Promise.race([sourceRead.promise, lateRelay.then(() => { throw new Error('Relay did not read its source'); })]);
    try {
      edge({ type: 'active', activeFlags: [] });
      await until('settled running during relay', read('running during relay'), (value) => statusOf(value) === 'running');
      await neo.refreshDriverWork();
    } finally {
      releaseSource.resolve();
      neo.readQuestionSource = readSource;
    }
    const refusedRelay = await lateRelay;
    wakes.push({ relay: refusedRelay });
    assert(refusedRelay.kind === 'completed');
    assert.match((refusedRelay.value as { reason?: string }).reason ?? '', /^no_worker_question:/);
    assert.equal(todoSessions.readNudge(todo.id)?.turnQuestionWake, undefined);
    assert.equal(store.listQuestions(askId).filter((card) => card.state === 'open').length, 0);
    recipientAvailable = true;
  }
  const connectionsBeforeDrop = sockets.length;
  sockets.at(-1)!.terminate();
  status = { type: 'active', activeFlags: ['waitingOnUserInput'] };
  await until('a reconnect after a settled clear', async () => sockets.length, (count) => count > connectionsBeforeDrop);
  const waitAfterDrop = await until(
    'a settled wait after the socket drops',
    read('wait after drop'),
    (value) => statusOf(value) === 'needs_you'
  );
  const questionAfterDrop = waitAfterDrop.detail.value?.turnQuestion;
  assert.equal(questionAfterDrop?.id, initial.id);
  assert(
    questionAfterDrop && questionAfterDrop.wait > nextWait.detail.value!.turnQuestion!.wait,
    'a settled running read followed by a settled wait advances even across a reconnect'
  );

  const old = Date.now() - 2 * 3_600_000;
  const currentIncident = todoSessions.readNudge(todo.id)!;
  todoSessions.recordNudge(todo.id, { ...currentIncident, since: old, nudges: 0 });
  todoSessions.recordRef(todo.id, ref, old, undefined, {}, { verb: 'start', adapter: ref.adapter });
  store.updateTodo(store.getTodo(todo.id)!, { state: 'doing', startedAt: old }, Date.now());
  await saveSync('done', old);
  const racingQuestion = { ...questionAfterDrop, wait: questionAfterDrop.wait + 1 };
  if (raceStop) {
    const observeStop = confirmStopped!;
    confirmStopped = async () => {
      await observeStop();
      pauseStatus = async () => {
        await todoSessions.write('stageTurnQuestion', todo.id, racingQuestion, Date.now());
      };
    };
  }
  recipientAvailable = false;
  await neo.refreshDriverWork();
  const beforeStop = wakes.at(-1);
  assert.deepEqual(beforeStop?.outcome, { dropped: 'no_session' });
  assert.equal(traffic.filter(({ method }) => method === 'turn/interrupt').length, 1);
  if (raceStop) {
    const stalled = store.getTodo(todo.id);
    assert.equal(stalled?.blockedBy, 'stalled');
    assert.match(stalled?.blockedReason ?? '', /stop_stage_changed: the stop was confirmed/);
    assert.equal(pendingAtStart, undefined);
    assert.deepEqual(todoSessions.readRef(todo.id), ref);
    assert.equal(todoSessions.readNudge(todo.id)?.turnQuestionWait, racingQuestion.wait);
  } else if (confirmStop) {
    assert.notEqual(pendingAtStart, undefined, JSON.stringify(store.getTodo(todo.id)));
    assert.equal(pendingAtStart, null, 'the confirmed stop clears the former prompt before replacement starts');
    assert.deepEqual(todoSessions.readRef(todo.id), replacement);
    assert.equal(todoSessions.readNudge(todo.id)?.turnQuestionWake, undefined);
    const refusal = await relayPrompt();
    wakes.push({ relay: refusal });
    assert(refusal.kind === 'completed');
    assert.match((refusal.value as { reason?: string }).reason ?? '', /^no_worker_question:/);
  } else {
    assert.equal(store.getTodo(todo.id)?.blockedBy, 'stalled');
    assert.match(store.getTodo(todo.id)?.blockedReason ?? '', refuseStop ? /stop_failed/ : /stop_unconfirmed/);
    assert.deepEqual(todoSessions.readRef(todo.id), ref);
    recipientAvailable = true;
    await neo.refreshDriverWork();
    assert.equal(mailbox().length, 5, 'an unsuccessful stop leaves the pending wake deliverable');
    assert.deepEqual(wakes.at(-1)?.event, beforeStop?.event);
    store.updateTodo(store.getTodo(todo.id)!, { state: 'doing' }, Date.now());
    const statusRead = Promise.withResolvers<void>();
    const releaseStatus = Promise.withResolvers<void>();
    pauseStatus = async () => {
      statusRead.resolve();
      await releaseStatus.promise;
    };
    const settling = neo.refreshDriverWork();
    await Promise.race([statusRead.promise, settling.then(() => { throw new Error('Runner did not read status'); })]);
    let opened: string;
    try {
      const relay = await relayPrompt();
      wakes.push({ relay });
      assert(relay.kind === 'completed');
      const value = relay.value as { ok: boolean; question: { id: string } };
      assert(value.ok, JSON.stringify(relay));
      opened = value.question.id;
      assert.equal(store.getQuestion(opened)?.state, 'open');
      edge({ type: 'active', activeFlags: [] });
      await until('settled running after card commit', read('running after card commit'), (value) => statusOf(value) === 'running');
    } finally {
      releaseStatus.resolve();
    }
    await settling;
    assert.equal(store.getQuestion(opened)?.state, 'retired', 'the status read finds and retires the concurrently committed card');
  }

  turn = { id: 'turn-1', status: 'completed' };
  edge({ type: 'idle' });
  const done = await until('turn evidence reads done', read('turn completed'), (value) => statusOf(value) === 'done');
  assert.equal(done.detail.value?.turnQuestion, undefined);
  if (!confirmStop) {
    await todoSessions.write('stageTurnQuestion', todo.id, questionAfterDrop, Date.now());
    await relayRefusal(relayPrompt(), /^no_worker_question:/);
    assert.equal(store.listQuestions(askId).filter((card) => card.state === 'open').length, 0);
    store.settleMatter(store.getMatter(askId)!, 'done', 'The Codex turn ended.', Date.now());
    neo.sessionWatcher.sessionNotices = [{
      key: neoSessionKey(ref), ref, title, kind: 'needs_you', at: questionAfterDrop.at, question: questionAfterDrop,
    }];
    await relayRefusal(relayPrompt(undefined, { session: neoSessionKey(ref) }), /^no_worker_question:/);
    assert.equal(store.listOpenMatters().length, 0, 'a stale session notice leaves no card or open matter');
  }

  await socket.close();
  console.log(
    `PASS: ${reads.length} RPC read pairs, ${mailbox().length} distinct wakes; relay reused the open card and retried after busy and failed reads; ${raceStop ? 'the confirmed stop preserved the newer stage and reported the race' : confirmStop ? 'confirmed stop cleared the old stage before redispatch' : 'late todo and session relays were refused, and both wait-end and relay commit orders settled correctly'}.`
  );
}
try {
  await verify();
} finally {
  writeFileSync(join(run, 'evidence/codex-work-status.json'), JSON.stringify({ reads, traffic, wakes, notices }, null, 2));
  await service?.dispose();
  await app?.cleanup();
  peer.close();
  http.close();
}
