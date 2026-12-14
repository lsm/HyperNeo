process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { createWebSocketHandlers } from '../../../packages/daemon/src/routes/setup-websocket.ts';
import { revealAsk } from './queue-ask.mjs';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const [label, directory] = process.argv.slice(2);
const run = resolve(directory);
const count = Number(/-n(\d+)/.exec(label ?? '')?.[1] ?? 200);
const refreshes = Number(process.env.PERF_REFRESHES ?? 20);
const throttle = Number(process.env.PERF_CPU_THROTTLE ?? 4);
assert(label);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const path of ['workspace', 'evidence']) mkdirSync(join(run, path), { recursive: true });
const network = globalThis.fetch;
globalThis.fetch = (() => {
  throw new Error('External HTTP disabled');
}) as typeof fetch;
const { chromium } = createRequire(join(process.env.NODE_PATH ?? '', 'x'))('playwright');
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
});
hub.registerTransport(transport);
let front: ReturnType<typeof Bun.serve> | undefined;
let browser: { close(): Promise<void> } | undefined;
const evidence: Record<string, unknown> = { label, count, refreshes, throttle, passed: false };
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  await transport.connect();
  await app.db.updateGlobalSettings({ language: 'en' });
  const root = 'neo:10000000-0000-4000-8000-000000013380';
  const now = Date.now();
  await app.db.createSession({
    id: root,
    title: 'Synthetic todo list',
    workspacePath: join(run, 'workspace'),
    createdAt: new Date(now).toISOString(),
    lastActiveAt: new Date(now).toISOString(),
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  const db = app.db.getDatabase();
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const store = new NeoAskTodoRepository(db);
  store.openMatter({ id: 'perf', title: `${count} live todos`, sessionId: root, projectId: null, originMessageId: null, request: 'Synthetic list performance', createdAt: now });
  for (let i = 0; i < count; i++)
    store.addTodo(`perf-${i}`, 'perf', {
      title: i % 4 === 0 ? `Step ${i} writes /tmp/perf/report-${i}.md` : `Step ${i} of the synthetic list`,
      doneWhen: 'Observed synthetic result',
      check: null,
      instruction: null,
      named: null,
    }, now + i);
  const dist = resolve('packages/web/dist');
  assert(existsSync(join(dist, 'neo/index.html')));
  front = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request, server) {
      const refusal = await app.guardRequest(request);
      if (refusal) return refusal;
      const path = new URL(request.url).pathname;
      if (path === '/ws') {
        const device = await app.authenticateUpgrade(request, '127.0.0.1');
        if (!device) return new Response('Unauthorized', { status: 401 });
        if (server.upgrade(request, { data: { connectionSessionId: 'global', device } })) return;
        return new Response('Upgrade failed', { status: 500 });
      }
      const file = Bun.file(join(dist, path === '/neo' ? 'neo/index.html' : path));
      return (await file.exists()) ? new Response(file) : new Response('Not found', { status: 404 });
    },
    websocket: createWebSocketHandlers(app.transport, app.sessionManager),
  });
  assert.notEqual(front.port, 8399);
  const opened = await chromium.launch({ headless: true, ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}) });
  browser = opened;
  const paired = await hub.request<{ ok: boolean; code: string }>('operation.invoke', { name: 'device.pair.create', input: { kind: 'human', name: 'Synthetic list browser' } });
  assert(paired.ok);
  const pairBase = `http://127.0.0.1:${app.server.port}`;
  const pairing = await opened.newContext();
  const response = await pairing.request.post(`${pairBase}/pair`, { headers: { origin: pairBase }, data: { code: paired.code, name: 'Synthetic list browser' } });
  assert.equal(response.status(), 200);
  const storageState = await pairing.storageState();
  await pairing.close();
  const context = await opened.newContext({ storageState, viewport: { width: 1024, height: 1366 } });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  const metrics = async () => {
    const { metrics: all } = await cdp.send('Performance.getMetrics');
    const pick = (name: string) => all.find((metric: { name: string }) => metric.name === name).value * 1000;
    return { script: pick('ScriptDuration'), layout: pick('LayoutDuration') + pick('RecalcStyleDuration'), task: pick('TaskDuration') };
  };
  const rows = page.locator('[data-ask="perf"]:visible [data-ask-todo]');
  const started = Date.now();
  await page.goto(`http://127.0.0.1:${front.port}/neo`);
  const work = page.getByRole('button', { name: /^Your work/ });
  await work.first().waitFor({ timeout: 30_000 });
  if (await work.first().isVisible()) await work.first().click();
  await page.locator('[data-human-queue]:visible, [data-ask="perf"]:visible').first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1500);
  const mountStart = await metrics();
  const tracing = label.includes('-mounttrace');
  const traceEvents: unknown[] = [];
  if (tracing) {
    cdp.on('Tracing.dataCollected', (data: { value: unknown[] }) => traceEvents.push(...data.value));
    await cdp.send('Tracing.start', { categories: 'devtools.timeline,disabled-by-default-devtools.timeline', transferMode: 'ReportEvents' });
  }
  if (label.includes('-mountprofile')) {
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
    await cdp.send('Profiler.start');
  }
  await (await revealAsk(page, 'perf')).first().waitFor({ timeout: 30_000 });
  await page.waitForFunction((n) => document.querySelectorAll('[data-ask="perf"] [data-ask-todo]').length >= n, Math.min(count, 1), { timeout: 60_000 });
  await page.waitForTimeout(1000);
  const mountEnd = await metrics();
  if (tracing) {
    const done = new Promise((resolve) => cdp.once('Tracing.tracingComplete', resolve));
    await cdp.send('Tracing.end');
    await done;
    writeFileSync(join(run, `evidence/${label}.trace.json`), JSON.stringify(traceEvents));
  }
  if (label.includes('-mountprofile')) {
    const { profile } = await cdp.send('Profiler.stop');
    writeFileSync(join(run, `evidence/${label}.cpuprofile`), JSON.stringify(profile));
  }
  evidence.cardMountTaskMs = +(mountEnd.task - mountStart.task).toFixed(1);
  evidence.firstRenderMs = Date.now() - started;
  evidence.rowsAtOpen = await rows.count();
  for (let step = 0; step < 50 && (await rows.count()) < count; step++) {
    await rows.last().scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
  }
  evidence.rows = await rows.count();
  assert.equal(evidence.rows, count);
  await page.screenshot({ path: join(run, `evidence/${label}-end.png`) });
  await rows.first().scrollIntoViewIfNeeded();
  await page.waitForTimeout(2000);
  const idleStart = await metrics();
  await page.waitForTimeout(400 * refreshes);
  const idleEnd = await metrics();
  evidence.idlePer400Ms = +((idleEnd.task - idleStart.task) / refreshes).toFixed(2);
  const before = await metrics();
  if (label.endsWith('-profile')) {
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.start');
  }
  for (let i = 0; i < refreshes; i++) {
    app.messageHub.event('neo.changed', {});
    await page.waitForTimeout(400);
  }
  const after = await metrics();
  if (label.endsWith('-profile')) {
    const { profile } = await cdp.send('Profiler.stop');
    writeFileSync(join(run, `evidence/${label}.cpuprofile`), JSON.stringify(profile));
  }
  evidence.perRefresh = {
    scriptMs: +((after.script - before.script) / refreshes).toFixed(2),
    layoutMs: +((after.layout - before.layout) / refreshes).toFixed(2),
    taskMs: +((after.task - before.task) / refreshes).toFixed(2),
  };
  await page.screenshot({ path: join(run, `evidence/${label}.png`) });
  evidence.passed = true;
} finally {
  await browser?.close();
  front?.stop(true);
  await transport.close();
  await app.cleanup();
  globalThis.fetch = network;
  writeFileSync(join(run, `evidence/${label}.json`), JSON.stringify(evidence, null, 2));
}
console.log(JSON.stringify(evidence));
