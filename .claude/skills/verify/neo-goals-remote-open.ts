import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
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

async function open(dir: string) {
  const app = await createDaemonApp({
    config: {
      ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(dir, 'data/daemon.db'), workspaceRoot: dir }),
      disableWorktrees: true,
    },
    verbose: false,
  });
  await app.spaceRuntimeService?.ready();
  await app.jobProcessor.stop();
  const url = `ws://127.0.0.1:${app.server.port}/ws`;
  const hub = new MessageHub({ defaultSessionId: 'global' });
  const transport = new WebSocketClientTransport({
    url,
    createSocket: (at) => createLocalSocket(at, join(dir, 'data/local-rpc.credential')),
    autoReconnect: false,
  });
  hub.registerTransport(transport);
  await transport.connect();
  const invoke = <T>(name: string, input: object) =>
    hub.request<T>('operation.invoke', { name, input }, { timeout: 30_000 });
  return { app, url, invoke, transport };
}

if (process.argv.includes('--worker')) {
  const worker = await open(run);
  process.once('SIGTERM', () => {
    void worker.transport.close().then(() => worker.app.cleanup()).then(() => process.exit(0));
  });
  const code = await worker.invoke<{ code: string }>('device.pair.create', { kind: 'daemon' });
  process.send!({ url: worker.url, code: code.code });
} else {
  assert.equal(process.env.HOME, join(run, 'home'));
  assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
  const evidence: Record<string, unknown> = { passed: false };
  mkdirSync(join(run, 'evidence'), { recursive: true });
  const { chromium } = createRequire(join(process.env.NODE_PATH ?? '', 'x'))('playwright');

  const other = join(run, 'b');
  const sessionId = crypto.randomUUID();
  const ref = { adapter: 'claude-desktop', id: `local_${sessionId}`, daemon: 'worker' };
  const native = `claude://claude.ai/epitaxy/${ref.id}`;
  const bridge = 'https://claude.ai/code/session_SyntheticRemote';
  function synthetic(dir: string, cliSessionId: string, id: string, bridgeId: string) {
    const records = join(dir, 'home/Library/Application Support/Claude/claude-code-sessions/a/b');
    const registrations = join(dir, 'home/.claude/sessions');
    for (const part of [records, registrations, join(dir, 'bin'), join(dir, 'data'), join(dir, 'tmp'), join(dir, 'project')])
      mkdirSync(part, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(records, `${id}.json`),
      JSON.stringify({
        sessionId: id,
        cliSessionId,
        cwd: join(dir, 'project'),
        title: 'Synthetic worker',
        permissionMode: 'auto',
        remoteControlUserEnabled: true,
        bridgeSessionIds: [bridgeId],
        lastActivityAt: Date.now(),
      })
    );
    writeFileSync(
      join(registrations, `${process.pid}.json`),
      JSON.stringify({
        sessionId: cliSessionId,
        pid: process.pid,
        procStart: execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(process.pid)], {
          env: { LC_ALL: 'C', TZ: 'UTC' },
          encoding: 'utf8',
        }).trim(),
        bridgeSessionId: bridgeId,
        entrypoint: 'claude-desktop',
        version: '2.1.302',
        status: 'idle',
        statusUpdatedAt: Date.now(),
      })
    );
    const running = JSON.stringify([{ sessionId: cliSessionId, pid: process.pid, status: 'idle' }]);
    for (const [name, body] of [['claude', `echo '${running}'`], ['gh', 'exit 1'], ['ps', 'exit 0']])
      writeFileSync(join(dir, 'bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  }
  synthetic(other, sessionId, ref.id, 'session_SyntheticRemote');
  const localId = crypto.randomUUID();
  const here = { adapter: 'claude-desktop', id: `local_${localId}` };
  const hereNative = `claude://claude.ai/epitaxy/${here.id}`;
  const hereBridge = 'https://claude.ai/code/session_SyntheticLocal';
  synthetic(run, localId, here.id, 'session_SyntheticLocal');
  process.env.PATH = `${join(run, 'bin')}:${process.env.PATH}`;

  const child = spawn(process.execPath, [import.meta.path, '--worker', other], {
    env: {
      HOME: join(other, 'home'),
      HYPERNEO_DATA_DIR: join(other, 'data'),
      TMPDIR: join(other, 'tmp'),
      NODE_ENV: 'test',
      PATH: `${join(other, 'bin')}:${process.env.PATH}`,
    },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = new Promise((done) => child.once('close', done));
  let home: Awaited<ReturnType<typeof open>> | undefined;
  let front: ReturnType<typeof Bun.serve> | undefined;
  let browser: { close(): Promise<void> } | undefined;
  try {
    const paired = await new Promise<{ url: string; code: string }>((done, fail) => {
      child.once('message', (value) => done(value as { url: string; code: string }));
      child.once('close', (code) => fail(new Error(`Worker daemon exited with ${code}`)));
    });
    home = await open(run);
    let { app, invoke } = home;
    await app.db.updateGlobalSettings({ language: 'en' });
    const attached = await invoke<{ kind: string }>('daemon.attach', { daemonId: ref.daemon, ...paired });
    assert.equal(attached.kind, 'attached');
    const { sessionId: neo } = await invoke<{ sessionId: string }>('neo.open', {});
    const db = app.db.getDatabase();
    const store = new NeoMatterRepository(db);
    const now = Date.now();
    for (const [id, title, doneWhen] of [
      ['goal', 'Move the shared code', 'The package builds alone'],
      ['plain', 'Tidy the release notes', null],
    ] as const) {
      store.openMatter({
        id, sessionId: neo, projectId: null, originMessageId: `neo-track:${id}`, title, request: title, createdAt: now,
      });
      store.addTodo(
        `${id}-step`, id,
        { title: `Remote step of ${id}`, doneWhen: 'Done', check: null, instruction: null, named: null, approvedAt: now, dependsOn: [] },
        now
      );
      store.updateTodo(store.getTodo(`${id}-step`)!, { state: 'doing' }, now);
      db.prepare(
        `INSERT INTO neo_todo_sessions (todo_id, target, ref, started_at, link) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(todo_id) DO UPDATE SET target = excluded.target, ref = excluded.ref, link = excluded.link`
      ).run(`${id}-step`, JSON.stringify({ kind: 'existing', ref }), JSON.stringify(ref), now, native);
      if (doneWhen) db.prepare('UPDATE neo_matters SET done_when = ? WHERE id = ?').run(doneWhen, id);
    }
    store.openMatter({
      id: 'here', sessionId: neo, projectId: null, originMessageId: 'neo-track:here',
      title: 'Keep the local step', request: 'Keep the local step', createdAt: now,
    });
    store.addTodo(
      'here-step', 'here',
      { title: 'Step on this machine', doneWhen: 'Done', check: null, instruction: null, named: null, approvedAt: now, dependsOn: [] },
      now
    );
    store.updateTodo(store.getTodo('here-step')!, { state: 'doing' }, now);
    db.prepare('UPDATE neo_matters SET done_when = ? WHERE id = ?').run('It stays', 'here');
    db.prepare(
      `INSERT INTO neo_todo_sessions (todo_id, target, ref, started_at, link) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(todo_id) DO UPDATE SET target = excluded.target, ref = excluded.ref, link = excluded.link`
    ).run('here-step', JSON.stringify({ kind: 'existing', ref: here }), JSON.stringify(here), now, hereNative);
    const codex = { adapter: 'codex-desktop', id: crypto.randomUUID(), daemon: ref.daemon };
    store.openMatter({
      id: 'codex', sessionId: neo, projectId: null, originMessageId: 'neo-track:codex',
      title: 'Ship the codex step', request: 'Ship the codex step', createdAt: now,
    });
    store.addTodo(
      'codex-step', 'codex',
      { title: 'Codex step elsewhere', doneWhen: 'Done', check: null, instruction: null, named: null, approvedAt: now, dependsOn: [] },
      now
    );
    store.updateTodo(store.getTodo('codex-step')!, { state: 'doing' }, now);
    db.prepare('UPDATE neo_matters SET done_when = ? WHERE id = ?').run('It ships', 'codex');
    db.prepare(
      `INSERT INTO neo_todo_sessions (todo_id, target, ref, started_at, link) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(todo_id) DO UPDATE SET target = excluded.target, ref = excluded.ref, link = excluded.link`
    ).run('codex-step', JSON.stringify({ kind: 'existing', ref: codex }), JSON.stringify(codex), now, `codex://threads/${codex.id}`);
    const group = {
      id: crypto.randomUUID(),
      at: now,
      line: 'Claude · Synthetic remote worker needs you',
      lineCodes: [],
      notices: [
        { key: 'remote', ref, title: 'Synthetic remote worker', kind: 'needs_you', at: now, link: native },
      ],
    };
    await app.db.writeSDKMessage('saveSDKMessage', neo, {
      type: 'system', subtype: 'session_notices', uuid: group.id, session_id: neo, content: group.line, group,
    } as never);
    await home.transport.close();
    await app.cleanup();
    home = await open(run);
    ({ app, invoke } = home);

    const dist = resolve('packages/web/dist');
    let viewer = '203.0.113.7';
    front = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request, server) {
        const refusal = await app.guardRequest(request);
        if (refusal) return refusal;
        const path = new URL(request.url).pathname;
        if (path === '/ws') {
          const device = await app.authenticateUpgrade(request, viewer);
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
    const human = await pairing.request.post(`${base}/pair`, { headers: { origin: base }, data: { code, name } });
    assert.equal(human.status(), 200);
    const storageState = await pairing.storageState();
    const results: Record<string, unknown> = {};

    const clients: (readonly [string, string, number, number])[] = [
      ['web', 'goals', 1280, 800],
      ['web', 'inbox', 1280, 800],
      ['web', 'chat', 1280, 800],
      ['phone', 'chat', 390, 844],
      ['phone', 'goals', 390, 844],
      ['desktop-app', 'goals', 1280, 800],
      ['desktop-app', 'here', 1280, 800],
      ['phone', 'here', 390, 844],
    ];
    for (const [client, tab, width, height] of clients) {
      viewer = client === 'desktop-app' && tab === 'here' ? '127.0.0.1' : '203.0.113.7';
      const context = await opened.newContext({
        storageState,
        viewport: { width, height },
        locale: 'en-US',
        ...(client === 'phone' ? { hasTouch: true, isMobile: true } : {}),
      });
      const origin = `http://127.0.0.1:${front.port}`;
      await context.route(/^https:\/\/claude\.ai\//, (route: { fulfill(response: object): Promise<void> }) =>
        route.fulfill({ contentType: 'text/html', body: '<h1>Remote Control session</h1>' })
      );
      await context.addInitScript((desktop: boolean) => {
        const handoffs: string[] = [];
        Reflect.set(window, 'handoffs', handoffs);
        const openWindow = window.open.bind(window);
        window.open = (url, target, features) => {
          if (url && url !== 'about:blank') handoffs.push(String(url));
          return openWindow(url, target, features);
        };
        if (desktop)
          Reflect.set(window, '__TAURI_INTERNALS__', {
            invoke: async (command: string, input: { url?: string }) => {
              if (command === 'plugin:session-links|open') handoffs.push(String(input.url));
            },
            transformCallback: () => 0,
          });
      }, client === 'desktop-app');
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
      const launches: string[] = [];
      const protocol = await context.newCDPSession(page);
      await protocol.send('Page.enable');
      protocol.on('Page.frameRequestedNavigation', (event: { url: string }) => {
        if (event.url.startsWith('claude:')) launches.push(event.url);
      });
      await page.goto(`${origin}/neo`);
      if (client === 'phone' && tab !== 'chat')
        await page.getByRole('button', { name: /^Your work/ }).first().click();
      if (tab === 'goals' || tab === 'here') await page.getByRole('button', { name: 'Goals', exact: true }).click();
      if (tab === 'inbox') await page.locator('[data-queue-state="all"]').click();
      const matter = { goals: 'goal', inbox: 'plain', here: 'here' }[tab];
      const row = page.locator(tab === 'chat' ? '[data-notice="remote"]' : `[data-ask="${matter}"]:visible`);
      const button = row.locator('button, a').filter({ hasText: /^Open/ }).first();
      await button.waitFor();
      await page.waitForTimeout(1_000);
      const key = `${client}-${tab}`;
      await page.screenshot({ path: join(run, `evidence/${key}-before-click.png`) });
      const popup = context.waitForEvent('page', { timeout: 5_000 }).catch(() => null);
      await button.click();
      const tabOpened = await popup;
      for (let n = 0; n < 60; n++) {
        const settled = tabOpened ? tabOpened.isClosed() || [bridge, hereBridge].includes(tabOpened.url()) : n >= 3;
        if (settled) break;
        await page.waitForTimeout(1_000);
      }
      await page.waitForTimeout(1_000);
      await page.screenshot({ path: join(run, `evidence/${key}-after-click.png`) });
      let tabUrl = tabOpened && !tabOpened.isClosed() ? tabOpened.url() : null;
      let website: string | null = null;
      if (client === 'web') {
        await row.getByText('Claude Desktop did not open here.', { exact: false }).waitFor();
        await page.screenshot({ path: join(run, `evidence/${key}-no-app.png`) });
        const again = context.waitForEvent('page');
        await button.evaluate((node: HTMLElement) => node.click());
        const fallback = await again;
        await fallback.waitForURL(bridge);
        website = fallback.url();
      }
      if (key === 'desktop-app-here') {
        await button.click();
        await page.waitForFunction(() => (Reflect.get(window, 'handoffs') as string[]).length > 1);
      }
      const links = await page.evaluate(() => Reflect.get(window, 'handoffs') as string[]);
      if (tabUrl === bridge || tabUrl === hereBridge) await tabOpened!.screenshot({ path: join(run, `evidence/${key}-opened.png`) });
      results[key] = { tabUrl, website, launches, handoffs: links, row: await row.innerText() };
      await context.close();
    }
    evidence.results = results;
    const elsewhere = await opened.newContext({ storageState, viewport: { width: 1280, height: 800 }, locale: 'en-US' });
    const codexPage = await elsewhere.newPage();
    codexPage.setDefaultTimeout(30_000);
    await codexPage.goto(`http://127.0.0.1:${front.port}/neo`);
    await codexPage.getByRole('button', { name: 'Goals', exact: true }).click();
    await codexPage.locator('[data-ask="codex"]:visible').locator('button').filter({ hasText: /^Open/ }).first().click();
    await codexPage.getByText('This chat is on worker.', { exact: false }).waitFor();
    await codexPage.waitForTimeout(1_000);
    await codexPage.screenshot({ path: join(run, 'evidence/web-goals-codex-after-click.png') });
    await elsewhere.close();
    child.kill('SIGTERM');
    await exited;
    const context = await opened.newContext({ storageState, viewport: { width: 390, height: 844 }, locale: 'en-US' });
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    await page.goto(`http://127.0.0.1:${front.port}/neo`);
    await page.getByRole('button', { name: /^Your work/ }).first().click();
    await page.getByRole('button', { name: 'Goals', exact: true }).click();
    const row = page.locator('[data-ask="goal"]:visible');
    await row.getByText('This chat didn’t open.').waitFor();
    assert.equal(await row.getByRole('button', { name: /^Open/ }).first().isDisabled(), true);
    await page.screenshot({ path: join(run, 'evidence/phone-goals-unreachable.png') });
    evidence.unreachable = await row.innerText();
    await context.close();
    const inApp = (url: string) => url.replace('https:', 'claude:');
    for (const [key, result] of Object.entries(results)) {
      const { tabUrl, website, launches, handoffs } = result as {
        tabUrl: string | null; website: string | null; launches: string[]; handoffs: string[];
      };
      assert(![...handoffs, ...launches].includes(native), `${key} handed this machine a session it does not have`);
      if (key === 'desktop-app-here') assert.deepEqual(handoffs, [hereNative, hereNative], key);
      else if (key === 'desktop-app-goals') assert.deepEqual(handoffs, [inApp(bridge)], key);
      else if (key === 'phone-here') assert.equal(tabUrl, hereBridge, `${key} did not reach the local session`);
      else if (key.startsWith('phone')) assert.equal(tabUrl, bridge, `${key} did not open the phone link`);
      else {
        assert.equal(tabUrl, null, `${key} opened the website first`);
        assert.deepEqual(launches, [inApp(bridge)], `${key} did not ask Claude Desktop`);
        assert.equal(website, bridge, `${key} offered no way on without the app`);
      }
    }
    evidence.passed = true;
  } finally {
    writeFileSync(join(run, 'evidence/neo-goals-remote-open.json'), JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify(evidence));
    await browser?.close();
    front?.stop(true);
    await home?.transport.close();
    await home?.app.cleanup();
    child.kill('SIGTERM');
    await exited;
  }
  process.exit(evidence.passed ? 0 : 1);
}
