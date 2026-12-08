import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createWebSocketHandlers } from '../../../packages/daemon/src/routes/setup-websocket.ts';
import { markActivity } from '../../../packages/daemon/src/storage/repositories/activity-marks-worker.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { revealAsk } from './queue-ask.mjs';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const evidence = join(run, 'evidence');
mkdirSync(evidence);
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
  },
  verbose: false,
});
const neo = 'neo:10000000-0000-4000-8000-000000012124';
const worker = '10000000-0000-4000-8000-000000012125';
const cardId = 'worker-activity-card';
const todoId = 'worker-activity-todo';
const browserLibrary = createRequire(import.meta.url)('playwright');
let browser;
let front;
const observed: Record<string, unknown> = {};
try {
  await app.spaceRuntimeService?.ready();
  await app.jobProcessor.stop();
  const at = new Date().toISOString();
  for (const id of [neo, worker]) {
    await app.db.createSession({
      id,
      title: id === neo ? 'Activity Neo' : 'Activity worker',
      type: 'worker',
      workspacePath: run,
      createdAt: at,
      lastActiveAt: at,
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
  }
  const db = app.db.getDatabase();
  new NeoRepository(db).reserveBinding({ sessionId: neo, kind: 'neo', projectId: null });
  await app.db.updateGlobalSettings({ language: 'en' });
  const todos = new NeoAskTodoRepository(db);
  todos.openMatter({
    id: cardId,
    title: 'Worker activity proof',
    sessionId: neo,
    projectId: null,
    originMessageId: null,
    request: 'Show the activity of the bound worker.',
    createdAt: Date.now(),
  });
  todos.addTodo(
    todoId,
    cardId,
    {
      title: 'Observe the worker',
      doneWhen: 'Worker state is visible',
      check: null,
      instruction: null,
      named: null,
    },
    Date.now()
  );
  const bindings = new NeoTodoSessionRepository(db);
  const ref = { adapter: 'hyperneo', id: worker };
  bindings.create(todoId, { verb: 'send', ref });
  bindings.recordRef(todoId, ref, Date.now(), `/session/${worker}`);

  const operation = async (name: string, input: object) => {
    const outcome = await invokeOperation(app.sessionManager.getOperationRegistry(), name, input, {
      source: 'rpc',
      principal: 'local',
      role: 'human',
    });
    assert.equal(outcome.kind, 'completed', name);
    return outcome.value;
  };
  const pair = (await operation('device.pair.create', {
    kind: 'human',
    name: 'Worker activity proof browser',
  })) as { ok: boolean; code: string };
  assert(pair.ok);
  const dist = resolve('packages/web/dist');
  front = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request, server) {
      const refusal = await app.guardRequest(request);
      if (refusal) return refusal;
      const path = new URL(request.url).pathname;
      if (path === '/pair') return app.handlePair(request);
      if (path === '/ws') {
        const device = await app.authenticateUpgrade(request, '127.0.0.1');
        if (!device) return new Response('Unauthorized', { status: 401 });
        if (server.upgrade(request, { data: { connectionSessionId: 'global', device } })) return;
        return new Response('Upgrade failed', { status: 500 });
      }
      const asset = path === '/neo' ? 'neo/index.html' : path.startsWith('/session/') ? 'index.html' : path;
      const file = Bun.file(join(dist, asset));
      return (await file.exists())
        ? new Response(file)
        : new Response('Not found', { status: 404 });
    },
    websocket: createWebSocketHandlers(app.transport, app.sessionManager),
  });
  assert(![8399, 8499].includes(front.port));
  observed.port = front.port;
  const origin = `http://127.0.0.1:${front.port}`;
  browser = await browserLibrary.chromium.launch({
    headless: true,
    executablePath: process.env.VERIFY_BROWSER || undefined,
  });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    locale: 'en-US',
  });
  const paired = await context.request.post(`${origin}/pair`, {
    headers: { origin },
    data: { code: pair.code, name: 'Worker activity proof browser' },
  });
  assert.equal(paired.status(), 200);
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  let offline = false;
  let disconnect = async () => {};
  let openedSockets = 0;
  let activityCursor: string | undefined;
  const resumeCursors: (string | undefined)[] = [];
  await page.routeWebSocket('**/ws', async (socket) => {
    if (offline) {
      await socket.close({ code: 1012, reason: 'Isolated proof disconnect' });
      return;
    }
    openedSockets++;
    const server = socket.connectToServer();
    disconnect = () => socket.close({ code: 1012, reason: 'Isolated proof disconnect' });
    socket.onMessage((message) => {
      const frame = JSON.parse(String(message));
      if (frame.data?.name === 'work.activity.read') resumeCursors.push(frame.data.input?.cursor);
      server.send(message);
    });
    server.onMessage((message) => {
      const frame = JSON.parse(String(message));
      if (
        frame.method === 'work.activity' &&
        frame.data.events.some((event: { ref: { id: string } }) => event.ref.id === worker)
      )
        activityCursor = frame.data.cursor;
      socket.send(message);
    });
  });
  await page.goto(`${origin}/neo`);
  const card = await revealAsk(page, cardId);
  const row = card.locator(`[data-ask-todo="${todoId}"] [data-worker-label]`);
  await row.getByText('HyperNeo · This computer', { exact: false }).waitFor();
  const see = async (label: string) => {
    await row.getByText(label, { exact: true }).waitFor();
    observed[label] = await row.innerText();
  };
  await see('Idle');
  assert.equal(
    await app.db.updateSession(worker, {
      processingState: JSON.stringify({ status: 'processing' }),
    }),
    'written'
  );
  await see('Running');
  assert(activityCursor, 'The browser received the live worker event');
  const from = activityCursor;
  const socketCount = openedSockets;
  const readsBeforeDisconnect = resumeCursors.length;
  offline = true;
  await disconnect();
  assert.equal(
    await app.db.updateSession(worker, { processingState: JSON.stringify({ status: 'queued' }) }),
    'written'
  );
  const started = Date.now();
  for (;;) {
    const reply = (await operation('work.activity.read', { cursor: from })) as {
      events: { ref: { id: string }; status?: string }[];
    };
    if (reply.events.some((event) => event.ref.id === worker && event.status === 'queued')) break;
    assert(Date.now() - started < 10000, 'The daemon recorded the offline worker change');
    await Bun.sleep(50);
  }
  assert.equal(await row.getByText('Running', { exact: true }).count(), 1);
  assert.equal(await row.getByText('Queued', { exact: true }).count(), 0);
  observed.offline = await row.innerText();
  offline = false;
  await see('Queued');
  assert(openedSockets > socketCount);
  assert(
    resumeCursors.slice(readsBeforeDisconnect).includes(from),
    'Reconnect resumes from the live cursor'
  );
  await page.screenshot({ path: join(evidence, 'neo-worker-reconnected.png') });
  observed.openedSockets = openedSockets;
  observed.resumeReadCount = resumeCursors.length - readsBeforeDisconnect;

  const session = await context.newPage();
  const markReads = new EventEmitter();
  const reads: { marks?: boolean }[] = [];
  await session.routeWebSocket('**/ws', (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      const frame = JSON.parse(String(message));
      if (frame.data?.name === 'work.activity.read') {
        reads.push(frame.data.input);
        if (frame.data.input.marks === true) markReads.emit('read');
      }
      server.send(message);
    });
  });
  await session.goto(`${origin}/session/${worker}`);
  await session.waitForFunction(() => window.__messageHubReady);
  await session.waitForURL(`**/session/${worker}`, { timeout: 12000 });
  if (!reads.some((read) => read.marks === true)) {
    await once(markReads, 'read', { signal: AbortSignal.timeout(12000) });
  }
  await session.getByTestId('chat-container').waitFor({ timeout: 12000 });

  await session.evaluate(() => {
    const output = document.createElement('output');
    document.body.prepend(output);
    window.__messageHub!.onEvent<{ marks?: { kind: string; worker?: string }[] }>(
      'work.activity',
      ({ marks }) => {
        const desktop = marks?.find((mark) => mark.kind === 'desktop.changed');
        if (desktop) output.textContent = `Desktop changed for ${desktop.worker}`;
      }
    );
  });
  markActivity(db, { kind: 'desktop', key: worker, at: Date.now() });
  app.reactiveDb.notifyChange('activity_marks');
  const mark = session.getByText(`Desktop changed for ${worker}`, { exact: true });
  await mark.waitFor({ timeout: 12000 });
  await session.screenshot({ path: join(evidence, 'session-activity.png') });
  observed.sessionActivityReads = reads.length;
  observed.sessionMark = await mark.innerText();
  observed.passed = true;
  console.log('PASS: Idle snapshot, Running live, Queued after reconnect, and a mark in session chat');
} finally {
  await browser?.close();
  front?.stop(true);
  await app.cleanup();
  writeFileSync(join(evidence, 'observed.json'), JSON.stringify(observed, null, 2));
}
