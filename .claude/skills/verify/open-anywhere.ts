import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { discoverCredentials } from '../../../packages/daemon/src/lib/credential-discovery.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { createWebSocketHandlers } from '../../../packages/daemon/src/routes/setup-websocket.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { NeoMatterRepository } from '../../../packages/daemon/src/storage/repositories/neo-matter-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
const home = join(run, 'home');
const evidence = join(run, 'evidence');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, home);
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const records = join(home, 'Library/Application Support/Claude/claude-code-sessions/a/b');
const registrations = join(home, '.claude/sessions');
const project = join(run, 'project');
for (const dir of [evidence, records, registrations, project, join(run, 'data')])
  mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
writeFileSync(
  join(run, 'bin/claude'),
  `#!/bin/sh\nexec '${process.execPath}' '${resolve('.claude/skills/verify/open-anywhere-claude.ts')}' "$@"\n`,
  { mode: 0o700 }
);

const codexThread = crypto.randomUUID();
mkdirSync(join(home, '.codex'), { recursive: true });
const codexRollout = join(run, 'rollout.jsonl');
writeFileSync(
  codexRollout,
  `${JSON.stringify({
    type: 'event_msg',
    timestamp: new Date().toISOString(),
    payload: { type: 'task_complete', turn_id: 'done', last_agent_message: 'Done' },
  })}\n`
);
const codexState = new Database(join(home, '.codex/state_5.sqlite'));
codexState.exec(`
  CREATE TABLE projects(id TEXT, name TEXT, updated_at_ms INTEGER);
  CREATE TABLE project_roots(project_id TEXT, path TEXT);
  CREATE TABLE threads(id TEXT PRIMARY KEY, name TEXT, title TEXT, first_user_message TEXT,
    cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT);
`);
codexState
  .prepare("INSERT INTO threads VALUES (?, 'Codex worker', '', '', ?, 'vscode', 0, ?, ?)")
  .run(codexThread, project, Date.now(), codexRollout);
codexState.close();
const ownAddress = Object.values(networkInterfaces())
  .flatMap((all) => all ?? [])
  .find(({ internal, family }) => !internal && family === 'IPv4')?.address;
assert(ownAddress, 'This proof needs a network address besides loopback');

const viewers = {
  'app-same': { peer: '127.0.0.1', width: 1280, height: 800, app: true, phone: false },
  'browser-same': { peer: '127.0.0.1', width: 1280, height: 800, app: false, phone: false },
  'app-other': { peer: '203.0.113.7', width: 1280, height: 800, app: true, phone: false },
  'browser-other': { peer: '203.0.113.7', width: 1280, height: 800, app: false, phone: false },
  phone: { peer: '203.0.113.9', width: 390, height: 844, app: false, phone: true },
};
type Viewer = keyof typeof viewers;
const states = ['stopped', 'working', 'terminal'] as const;
const cases = (Object.keys(viewers) as Viewer[]).flatMap((viewer) =>
  states.map((state) => ({ viewer, state, key: `${viewer}-${state}`, id: crypto.randomUUID() }))
);
const results: Record<string, { opened: string[]; said: string; label: string; seconds: number }> = {};
let passed = false;
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let transport: WebSocketClientTransport | undefined;
let browser: { close(): Promise<void> } | undefined;
const fronts: ReturnType<typeof Bun.serve>[] = [];
const terminals: ReturnType<typeof spawn>[] = [];

async function open() {
  const daemon = await createDaemonApp({
    config: {
      ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }),
      disableWorktrees: true,
    },
    verbose: false,
  });
  await daemon.jobProcessor.stop();
  const hub = new MessageHub({ defaultSessionId: 'global' });
  transport = new WebSocketClientTransport({
    url: `ws://127.0.0.1:${daemon.server.port}/ws`,
    createSocket: (at) => createLocalSocket(at, join(run, 'data/local-rpc.credential')),
    autoReconnect: false,
  });
  hub.registerTransport(transport);
  await transport.connect();
  app = daemon;
  const invoke = <T>(name: string, input: object) =>
    hub.request<T>('operation.invoke', { name, input }, { timeout: 60_000 });
  return { daemon, invoke };
}

try {
  for (const { id, key, state } of cases) {
    writeFileSync(
      join(records, `local_${id}.json`),
      JSON.stringify({
        sessionId: `local_${id}`,
        cliSessionId: id,
        cwd: project,
        title: key,
        permissionMode: 'auto',
        lastActivityAt: Date.now(),
      })
    );
    const transcripts = join(home, '.claude/projects', project.replace(/[/.]/g, '-'));
    mkdirSync(transcripts, { recursive: true });
    writeFileSync(join(transcripts, `${id}.jsonl`), '');
    if (state !== 'terminal') continue;
    const terminal = spawn('sleep', ['600'], { stdio: 'ignore' });
    terminals.push(terminal);
    writeFileSync(
      join(registrations, `${terminal.pid}.json`),
      JSON.stringify({
        pid: terminal.pid,
        sessionId: id,
        procStart: execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(terminal.pid)], {
          env: { LC_ALL: 'C', TZ: 'UTC' },
          encoding: 'utf8',
        }).trim(),
        entrypoint: 'cli',
        version: '2.1.358',
        status: 'busy',
      })
    );
  }
  let { daemon, invoke } = await open();
  await daemon.db.updateGlobalSettings({ language: 'en' });
  const { sessionId: neo } = await invoke<{ sessionId: string }>('neo.open', {});
  const db = daemon.db.getDatabase();
  const store = new NeoMatterRepository(db);
  const now = Date.now();
  for (const { id, key } of cases) {
    const ref = { adapter: 'claude-desktop', id: `local_${id}` };
    store.openMatter({
      id: key, sessionId: neo, projectId: null, originMessageId: `neo-track:${key}`, title: key, request: key, createdAt: now,
    });
    store.addTodo(
      `${key}-step`, key,
      { title: `Session ${key}`, doneWhen: 'Done', check: null, instruction: null, named: null, approvedAt: now, dependsOn: [] },
      now
    );
    store.updateTodo(store.getTodo(`${key}-step`)!, { state: 'doing' }, now);
    db.prepare('UPDATE neo_matters SET done_when = ? WHERE id = ?').run('Done', key);
    db.prepare(
      `INSERT INTO neo_todo_sessions (todo_id, target, ref, started_at, link) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(todo_id) DO UPDATE SET target = excluded.target, ref = excluded.ref, link = excluded.link`
    ).run(`${key}-step`, JSON.stringify({ kind: 'existing', ref }), JSON.stringify(ref), now, `claude://claude.ai/epitaxy/${ref.id}`);
  }
  const codex = { adapter: 'codex-desktop', id: codexThread };
  store.openMatter({
    id: 'codex', sessionId: neo, projectId: null, originMessageId: 'neo-track:codex', title: 'codex', request: 'codex', createdAt: now,
  });
  store.addTodo(
    'codex-step', 'codex',
    { title: 'Session codex', doneWhen: 'Done', check: null, instruction: null, named: null, approvedAt: now, dependsOn: [] },
    now
  );
  store.updateTodo(store.getTodo('codex-step')!, { state: 'doing' }, now);
  db.prepare('UPDATE neo_matters SET done_when = ? WHERE id = ?').run('Done', 'codex');
  db.prepare(
    `INSERT INTO neo_todo_sessions (todo_id, target, ref, started_at, link) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(todo_id) DO UPDATE SET target = excluded.target, ref = excluded.ref, link = excluded.link`
  ).run('codex-step', JSON.stringify({ kind: 'existing', ref: codex }), JSON.stringify(codex), now, `codex://threads/${codexThread}`);
  await transport!.close();
  await daemon.cleanup();
  ({ daemon, invoke } = await open());
  writeFileSync(
    join(home, '.claude/.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: 'synthetic-copy' } })
  );
  discoverCredentials(join(home, '.claude'), { platformName: 'linux' });
  assert.equal(process.env.CLAUDE_CODE_OAUTH_TOKEN, 'synthetic-copy');
  await Promise.all(
    cases
      .filter(({ state }) => state === 'working')
      .map(async ({ id }) => {
        const sent = await invoke<{ ok: boolean }>('work.send', {
          ref: { adapter: 'claude-desktop', id: `local_${id}` },
          message: 'Keep working',
        });
        assert.equal(sent.ok, true, JSON.stringify(sent));
      })
  );

  const { chromium } = createRequire(join(process.env.NODE_PATH ?? '', 'x'))('playwright');
  const opened = await chromium.launch({
    headless: true,
    args: ['--host-resolver-rules=MAP mac.test 127.0.0.1'],
    ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
  });
  browser = opened;
  const name = 'Synthetic browser';
  const { code } = await invoke<{ code: string }>('device.pair.create', { kind: 'human', name });
  const base = `http://127.0.0.1:${daemon.server.port}`;
  const pairing = await opened.newContext();
  const paired = await pairing.request.post(`${base}/pair`, { headers: { origin: base }, data: { code, name } });
  assert.equal(paired.status(), 200);
  const storageState = await pairing.storageState();
  const dist = resolve('packages/web/dist');
  const serve = (peer: string) => {
    const front = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request, server) {
        const refusal = await daemon.guardRequest(request);
        if (refusal) return refusal;
        const path = new URL(request.url).pathname;
        if (path === '/ws') {
          const device = await daemon.authenticateUpgrade(request, peer);
          if (!device) return new Response('Unauthorized', { status: 401 });
          if (server.upgrade(request, { data: { connectionSessionId: 'global', device } })) return;
          return new Response('Upgrade failed', { status: 500 });
        }
        const file = Bun.file(join(dist, path === '/neo' ? 'neo/index.html' : path));
        return (await file.exists()) ? new Response(file) : new Response('Not found', { status: 404 });
      },
      websocket: createWebSocketHandlers(daemon.transport, daemon.sessionManager),
    });
    fronts.push(front);
    return front;
  };

  await Promise.all(
    (Object.keys(viewers) as Viewer[]).map(async (viewer) => {
      const { peer, width, height, app: native, phone } = viewers[viewer];
      const front = serve(peer);
      const context = await opened.newContext({
        storageState,
        viewport: { width, height },
        locale: 'en-US',
        ...(phone ? { hasTouch: true, isMobile: true } : {}),
      });
      await context.route(/^https:\/\/claude\.ai\//, (route: { fulfill(response: object): Promise<void> }) =>
        route.fulfill({ contentType: 'text/html', body: '<h1>Remote Control session</h1>' })
      );
      await context.addInitScript((desktop: boolean) => {
        const handoffs: string[] = [];
        Reflect.set(window, 'handoffs', handoffs);
        if (desktop)
          Reflect.set(window, '__TAURI_INTERNALS__', {
            invoke: async (command: string, input: { url?: string }) => {
              if (command === 'plugin:session-links|open') handoffs.push(String(input.url));
            },
            transformCallback: () => 0,
          });
      }, native);
      for (const { state, key } of cases.filter((entry) => entry.viewer === viewer)) {
        const page = await context.newPage();
        page.setDefaultTimeout(20_000);
        const launches: string[] = [];
        const protocol = await context.newCDPSession(page);
        await protocol.send('Page.enable');
        protocol.on('Page.frameRequestedNavigation', (event: { url: string }) => {
          if (event.url.startsWith('claude:')) launches.push(event.url);
        });
        await page.goto(`http://127.0.0.1:${front.port}/neo`);
        if (phone) await page.getByRole('button', { name: /^Your work/ }).first().click();
        await page.getByRole('button', { name: 'Goals', exact: true }).click();
        const row = page.locator(`[data-ask="${key}"]:visible`);
        const button = row.locator('button').filter({ hasText: /^Open/ }).first();
        await button.scrollIntoViewIfNeeded();
        await page.waitForTimeout(1_000);
        const pages: { url(): string; isClosed(): boolean }[] = [];
        context.on('page', (tab: { url(): string; isClosed(): boolean }) => pages.push(tab));
        const found = async () => [
          ...launches,
          ...((await page.evaluate(() => Reflect.get(window, 'handoffs'))) as string[]),
          ...pages.filter((tab) => !tab.isClosed() && tab.url().startsWith('https:')).map((tab) => tab.url()),
        ];
        const status = row.locator('[role="status"]');
        const settle = async (before: number) => {
          const started = Date.now();
          await page.waitForTimeout(250);
          while (Date.now() - started < 50_000) {
            if ((await found()).length > before || ((await status.count()) && !(await button.isDisabled()))) break;
            await page.waitForTimeout(250);
          }
          return Math.round((Date.now() - started) / 100) / 10;
        };
        await button.click();
        let seconds = await settle(0);
        if (viewer.endsWith('-same')) {
          await page.waitForTimeout(2_000);
          await button.evaluate((node: HTMLElement) => node.click());
          seconds = Math.max(seconds, await settle(1));
        }
        await page.waitForTimeout(400);
        await row.scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(evidence, `${key}.png`) });
        results[key] = {
          opened: await found(),
          label: await button.innerText(),
          said: (await status.count()) ? await status.first().innerText() : '',
          seconds,
        };
        for (const tab of pages) if (!tab.isClosed()) await (tab as unknown as { close(): Promise<void> }).close();
        await page.close();
        assert(state);
      }
      await context.close();
    })
  );
  const notes: Record<string, boolean> = {};
  for (const [where, peer] of [['same', ownAddress], ['other', '203.0.113.7']]) {
    const context = await opened.newContext({
      storageState: {
        ...storageState,
        cookies: storageState.cookies.map((cookie: object) => ({ ...cookie, domain: 'mac.test' })),
      },
      viewport: { width: 1280, height: 800 },
      locale: 'en-US',
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    await page.goto(`http://mac.test:${serve(peer).port}/neo`);
    await page.getByRole('button', { name: 'Goals', exact: true }).click();
    await page.locator('[data-ask="codex"]:visible').locator('button').filter({ hasText: /^Open/ }).first().click();
    await page.waitForTimeout(2_000);
    notes[where] = (await page.getByText('This chat is on mac.test.', { exact: false }).count()) > 0;
    await page.screenshot({ path: join(evidence, `codex-${where}-network-name.png`) });
    await context.close();
  }
  writeFileSync(join(evidence, 'codex-notes.json'), JSON.stringify(notes));
  const calls = readFileSync(join(home, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const touched = (id: string) => calls.filter((call) => call.id === id && call.kind !== 'turn');
  const failures: string[] = [];
  if (notes.same || !notes.other) failures.push(`codex notes: ${JSON.stringify(notes)}`);
  for (const { id, key, viewer, state } of cases) {
    const { opened: links, said, label, seconds } = results[key];
    const same = viewer.endsWith('-same');
    const bridge = `session_${id.replaceAll('-', '')}`;
    const expected = same
      ? Array(2).fill(`claude://claude.ai/epitaxy/local_${id}`)
      : state === 'terminal'
        ? []
        : [`${viewer === 'phone' ? 'https' : 'claude'}://claude.ai/code/${bridge}`];
    if (JSON.stringify(links) !== JSON.stringify(expected))
      failures.push(`${key}: opened ${JSON.stringify(links)}, said ${JSON.stringify(said)}`);
    if (same && touched(id).length) failures.push(`${key}: touched the session it only had to show`);
    if (!same && state === 'terminal' && !/terminal/.test(said)) failures.push(`${key}: said ${JSON.stringify(said)}`);
    if (state === 'terminal' && label !== 'Open') failures.push(`${key}: the button says ${label}`);
    if (seconds > 20) failures.push(`${key}: took ${seconds} s`);
    if (state === 'working' && existsSync(join(home, `ended-${id}`))) failures.push(`${key}: the turn was stopped`);
  }
  writeFileSync(join(evidence, 'calls.json'), JSON.stringify(calls, null, 2));
  assert.deepEqual(failures, []);
  passed = true;
} finally {
  writeFileSync(join(evidence, 'open-anywhere.json'), JSON.stringify({ passed, results }, null, 2));
  console.log(JSON.stringify({ passed, results }, null, 1));
  await browser?.close();
  for (const front of fronts) front.stop(true);
  await transport?.close();
  await app?.cleanup();
  for (const terminal of terminals) terminal.kill('SIGKILL');
  if (existsSync(join(home, 'keepers')))
    for (const pid of readFileSync(join(home, 'keepers'), 'utf8').trim().split('\n'))
      try {
        process.kill(Number(pid), 'SIGKILL');
      } catch {}
}
process.exit(passed ? 0 : 1);
