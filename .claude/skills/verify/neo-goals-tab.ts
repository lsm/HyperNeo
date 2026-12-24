import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { createWebSocketHandlers } from '../../../packages/daemon/src/routes/setup-websocket.ts';
import { NeoMatterRepository } from '../../../packages/daemon/src/storage/repositories/neo-matter-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
const { chromium } = createRequire(join(process.env.NODE_PATH ?? '', 'x'))('playwright');
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }),
    disableWorktrees: true,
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
const evidence: Record<string, unknown> = { passed: false };
try {
  await app.spaceRuntimeService?.ready();
  await app.jobProcessor.stop();
  await transport.connect();
  await app.db.updateGlobalSettings({ language: 'en' });
  const invoke = <T>(name: string, input: object) => hub.request<T>('operation.invoke', { name, input });
  const { sessionId } = await invoke<{ sessionId: string }>('neo.open', {});
  const db = app.db.getDatabase();
  const store = new NeoMatterRepository(db);
  const now = Date.now();
  const matter = (id: string, title: string, doneWhen: string | null) => {
    const opened = store.openMatter({
      id, sessionId, projectId: null, originMessageId: `neo-track:${id}`, title, request: title, createdAt: now,
    });
    store.addTodo(
      `${id}-step`, id,
      { title: `Next step of ${id}`, doneWhen: 'Done', check: null, instruction: null, named: null, approvedAt: now, dependsOn: [] },
      now
    );
    if (doneWhen) db.prepare('UPDATE neo_matters SET done_when = ? WHERE id = ?').run(doneWhen, id);
    return opened;
  };
  matter('moving', 'Find ten users', 'Ten people use it every week');
  matter('asking', 'Pick a city', 'The first city is chosen');
  matter('plain', 'Fix the footer', null);
  matter('stuck', 'Cut the bill', 'The bill is under fifty dollars');
  store.updateTodo(
    store.getTodo('stuck-step')!,
    { state: 'blocked', blockedBy: 'failure', blockedReason: 'The export failed' },
    now
  );
  store.settleMatter(matter('ended', 'Speed up search', 'Search takes under a second'), 'done', 'Measured', now);
  store.askQuestion(
    'city', 'asking',
    { text: 'Which city first?', kind: 'yesno', options: null, multiple: false, noLabel: null, yesLabel: 'Berlin' },
    now
  );

  const dist = resolve('packages/web/dist');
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
  const opened = await chromium.launch({
    headless: true,
    ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
  });
  browser = opened;
  const name = 'Synthetic goals browser';
  const { code } = await invoke<{ code: string }>('device.pair.create', { kind: 'human', name });
  const base = `http://127.0.0.1:${app.server.port}`;
  const pairing = await opened.newContext();
  const paired = await pairing.request.post(`${base}/pair`, { headers: { origin: base }, data: { code, name } });
  assert.equal(paired.status(), 200);
  const storageState = await pairing.storageState();

  for (const [label, width, height] of [
    ['wide', 1280, 1000],
    ['phone', 390, 844],
  ] as const) {
    const context = await opened.newContext({ storageState, viewport: { width, height }, locale: 'en-US' });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const shown = () =>
      page.locator('[data-ask]:visible').evaluateAll((nodes: Element[]) => nodes.map((node) => node.getAttribute('data-ask')));
    await page.goto(`http://127.0.0.1:${front.port}/neo`);
    if (label === 'phone') await page.getByRole('button', { name: /^Your work/ }).first().click();
    await page.getByText('Which city first?', { exact: true }).last().waitFor();
    await page.locator('[data-queue-state="all"]').click();
    await page.locator('[data-ask="plain"]:visible').waitFor();
    const inbox = await shown();
    await page.screenshot({ path: join(run, `evidence/${label}-inbox.png`) });
    assert.deepEqual([...inbox].sort(), ['asking', 'plain', 'stuck']);
    assert.equal(await page.locator('[data-queue-state="working"]').innerText(), 'Working 2');

    await page.getByRole('button', { name: 'Goals', exact: true }).click();
    await page.getByText('Ten people use it every week').waitFor();
    const goals = await shown();
    const cards = page.locator('[data-neo-goals] [data-ask]');
    await page.waitForFunction(() => {
      const nodes = [...document.querySelectorAll('[data-neo-goals] [data-ask]')];
      return nodes.length > 0 && nodes.every((node) => {
        for (let at: Element | null = node; at; at = at.parentElement)
          if (Number(getComputedStyle(at).opacity) < 1) return false;
        return true;
      });
    });
    for (const box of await cards.evaluateAll((nodes: Element[]) => nodes.map((node) => node.getBoundingClientRect().height)))
      assert(box > 40, `card height ${box}`);
    await page.screenshot({ path: join(run, `evidence/${label}-goals.png`) });
    assert.deepEqual(goals, ['asking', 'stuck', 'moving', 'ended']);

    await page.getByRole('button', { name: '+ New goal', exact: true }).click();
    await page.waitForFunction(() => document.activeElement?.closest('.neo-composer-dock'));
    evidence[label] = { inbox, goals };
    await context.close();
  }
  evidence.passed = true;
  console.log('PASS goals tab lists goals, the Inbox only those that ask or are stuck, and New goal focuses the chat box');
} finally {
  await browser?.close();
  front?.stop(true);
  await transport.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/neo-goals-tab.json'), JSON.stringify(evidence, null, 2));
}
