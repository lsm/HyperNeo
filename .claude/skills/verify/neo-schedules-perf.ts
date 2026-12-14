process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { SessionScheduleRepository } from '../../../packages/daemon/src/storage/repositories/session-schedule-repository.ts';
import { createWebSocketHandlers } from '../../../packages/daemon/src/routes/setup-websocket.ts';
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
  const root = 'neo:10000000-0000-4000-8000-000000013500';
  const now = Date.now();
  await app.db.createSession({
    id: root,
    title: 'Synthetic schedules',
    workspacePath: join(run, 'workspace'),
    createdAt: new Date(now).toISOString(),
    lastActiveAt: new Date(now).toISOString(),
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  const db = app.db.getDatabase();
  new NeoRepository(db).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const schedules = new SessionScheduleRepository(db);
  const cadences = [
    { kind: 'every' as const, everyMs: 3_600_000 },
    { kind: 'cron' as const, cron: '30 9 * * *', timezone: 'America/New_York' },
    { kind: 'once' as const, at: now + 86_400_000 },
  ];
  for (let i = 0; i < count; i++) {
    const row = schedules.create({ target: { adapter: 'hyperneo', id: root }, sourceKind: 'reminder', sourceId: `reminder-${i}`, note: `Reminder ${i} of the synthetic schedule list`, cadence: cadences[i % 3], nudgeEvery: 4, createdBySession: null }, now + (i + 1) * 60_000, now + i);
    db.prepare('UPDATE session_schedules SET last_run_at = ?, last_outcome = ? WHERE id = ?').run(now - i * 60_000, 'delivered', row.id);
  }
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
  const cards = page.locator('[data-schedule]:visible');
  await page.goto(`http://127.0.0.1:${front.port}/neo`);
  const work = page.getByRole('button', { name: /^Your work/ });
  await work.first().waitFor({ timeout: 30_000 });
  if (await work.first().isVisible()) await work.first().click();
  await page.waitForTimeout(1500);
  const openStart = await metrics();
  if (label.includes('-openprofile')) {
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
    await cdp.send('Profiler.start');
  }
  await page.locator('[data-work-tabs]:visible button').filter({ hasText: /^Scheduled$/ }).first().click();
  await cards.first().waitFor({ timeout: 30_000 });
  await page.waitForFunction((n) => [...document.querySelectorAll('[data-schedule]')].filter((row) => row.checkVisibility()).length >= n, count, { timeout: 60_000 });
  await page.waitForTimeout(1500);
  const openEnd = await metrics();
  if (label.includes('-openprofile')) {
    const { profile } = await cdp.send('Profiler.stop');
    writeFileSync(join(run, `evidence/${label}.cpuprofile`), JSON.stringify(profile));
  }
  evidence.openTaskMs = +(openEnd.task - openStart.task).toFixed(1);
  evidence.rowsAtOpen = await cards.count();
  assert.equal(evidence.rowsAtOpen, count);
  const before = await metrics();
  for (let i = 0; i < refreshes; i++) {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForTimeout(600);
  }
  const after = await metrics();
  evidence.perRefreshTaskMs = +((after.task - before.task) / refreshes).toFixed(2);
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
