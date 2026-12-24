import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const run = process.argv.at(-1)!;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const module = await Bun.build({
  entrypoints: ['packages/web/src/neo/open-claude-session.ts'],
  target: 'browser',
});
assert(module.success, 'The production Open helper did not bundle');
const script = await module.outputs[0].text();
const componentEntry = join(run, 'publication.ts');
const webRoot = join(process.cwd(), 'packages/web');
const webRequire = createRequire(join(webRoot, 'package.json'));
writeFileSync(componentEntry, `
import { h, render } from 'preact';
import { NeoPublicationSession } from ${JSON.stringify(join(webRoot, 'src/neo/NeoPublicationSession.tsx'))};
import { NeoAskTodos } from ${JSON.stringify(join(webRoot, 'src/neo/NeoAskTodos.tsx'))};
import { connectionManager } from ${JSON.stringify(join(webRoot, 'src/lib/connection-manager.ts'))};
const session = { adapter: 'claude-desktop', id: 'synthetic-worker', daemon: 'paired' };
const source = { ...session, name: 'Desktop worker', label: 'Desktop worker', provider: 'Claude', remoteControl: 'on', link: 'https://claude.ai/code/session_StoredStale' };
let follows = 0;
connectionManager.getHub = async () => ({
  request: async (_method, { name }) => {
    if (name === 'neo.session.link') return source;
    if (name !== 'neo.session.follow') throw new Error('Unexpected operation');
    document.body.dataset.follows = String(++follows);
    return new Promise(resolve => {
      window.releaseFollow = result => {
        delete window.releaseFollow;
        resolve({ ...source, ...result });
      };
    });
  },
  onEvent: () => () => {},
  onConnection: () => () => {},
});
const card = new URLSearchParams(location.search).get('card');
if (card) {
  const worker = { ...source, daemon: card === 'other' ? 'other-peer' : source.daemon };
  const ask = { id: 'matter', title: 'Desktop matter', status: 'open', createdAt: 1, focusedSession: { ...source, link: null } };
  const todo = { id: 'todo', askId: ask.id, title: 'Desktop todo', state: 'doing', status: 'Working', priority: 'normal', createdAt: 1, worker, link: card === 'no-link' ? null : 'claude://claude.ai/epitaxy/synthetic-worker' };
  const entry = { ask, todos: [todo], questions: [], state: 'doing', doneCount: 0 };
  render(h(NeoAskTodos, { entry, onAnswer: () => {}, onOpen: (link) => { document.body.dataset.opened = link; } }), document.body);
} else {
  render(h(NeoPublicationSession, { session, onOpen: () => { throw new Error('Direct link opened'); } }), document.body);
}
`);
const publicationBundle = await Bun.build({
  entrypoints: [componentEntry],
  tsconfig: join(webRoot, 'tsconfig.json'),
  target: 'browser',
  plugins: [{
    name: 'publication-preact',
    setup(builder) {
      builder.onResolve({ filter: /^preact(?:\/.*)?$/ }, ({ path }) => ({ path: webRequire.resolve(path) }));
      builder.onResolve({ filter: /\?(?:url|raw|worker&url)$/ }, ({ path }) => ({ path, namespace: 'asset' }));
      builder.onLoad({ filter: /.*/, namespace: 'asset' }, () => ({ contents: 'export default "";', loader: 'js' }));
    },
  }],
});
assert(publicationBundle.success, 'The production publication control did not bundle');
const publicationScript = await publicationBundle.outputs[0].text();
const html = `<!doctype html><html lang="en"><title>Claude Remote Control Open proof</title>
<button id="open">Open</button><output>Idle</output>
<script type="module">
import { openCheckedClaudeSession } from '/open.js';
let checks = 0;
document.querySelector('button').onclick = async () => {
  const output = document.querySelector('output');
  output.textContent = 'Checking';
  const result = await openCheckedClaudeSession(() => {
    document.body.dataset.checks = String(++checks);
    return new Promise((resolve) => {
      window.releaseFollow = resolve;
    });
  });
  output.dataset.opened = String(result.opened);
  output.dataset.popupBlocked = String(result.popupBlocked === true);
  output.textContent = result.state;
};
</script></html>`;
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: (request) => {
    const path = new URL(request.url).pathname;
    const js = path === '/open.js' ? script : path === '/publication.js' ? publicationScript : null;
    if (js) return new Response(js, { headers: { 'Content-Type': 'text/javascript' } });
    return new Response(path === '/publication'
      ? '<!doctype html><html lang="en"><title>Publication Open proof</title><body><script type="module" src="/publication.js"></script></body></html>'
      : html, { headers: { 'Content-Type': 'text/html' } });
  },
});
const { chromium } = createRequire(import.meta.url)('playwright');
const bridge = 'https://claude.ai/code/session_SyntheticFresh';
const stale = 'https://claude.ai/code/session_SyntheticStale';
const source = { adapter: 'claude-desktop', link: bridge, remoteControl: 'on' };
const routes: string[] = [];
let browser;
try {
  browser = await chromium.launch({
    headless: true,
    ignoreDefaultArgs: ['--disable-popup-blocking'],
    executablePath: process.env.VERIFY_BROWSER || undefined,
  });
  const context = await browser.newContext({ hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const origin = server.url.origin;
  await context.route('**/*', async (route) => {
    const url = route.request().url();
    if (new URL(url).origin === origin) return route.continue();
    routes.push(url);
    if (url === bridge) return route.fulfill({ body: '<p>Confirmed Desktop bridge</p>' });
    return route.abort();
  });
  await page.goto(origin);
  const open = page.getByRole('button', { name: 'Open' });
  const release = (result: typeof source) =>
    page.evaluate((value) => Reflect.get(window, 'releaseFollow')(value), result);
  const popupEvent = context.waitForEvent('page');
  await open.click();
  const popup = await popupEvent;
  assert.equal(popup.url(), 'about:blank');
  assert.equal(await popup.evaluate(() => window.opener === null), true);
  assert.equal(await page.locator('output').textContent(), 'Checking');
  await release(source);
  await popup.getByText('Confirmed Desktop bridge').waitFor();
  assert.equal(popup.url(), bridge);
  await popup.close();

  const secondEvent = context.waitForEvent('page');
  await open.click();
  const second = await secondEvent;
  assert.equal(second.url(), 'about:blank');
  const closed = second.waitForEvent('close');
  await release({ ...source, link: stale, remoteControl: 'off' });
  await closed;
  await page.getByText('off', { exact: true }).waitFor();
  assert.deepEqual(routes, [bridge]);
  assert.equal(await page.locator('body').getAttribute('data-checks'), '2');

  await page.evaluate(() => { window.open = () => null; });
  await open.click();
  assert.equal(await page.locator('output').textContent(), 'Checking');
  await release(source);
  await page.getByText('on', { exact: true }).waitFor();
  assert.equal(await page.locator('output').getAttribute('data-opened'), 'false');
  assert.equal(await page.locator('output').getAttribute('data-popup-blocked'), 'true');
  assert.equal(context.pages().length, 1);

  const nativePage = await context.newPage();
  await nativePage.addInitScript(() => {
    const links: unknown[] = [];
    Reflect.set(window, 'nativeLinks', links);
    Reflect.set(window, '__TAURI_INTERNALS__', {
      invoke: async (command: string, input: { url: string }) => links.push({ command, input }),
    });
  });
  await nativePage.goto(origin);
  await nativePage.getByRole('button', { name: 'Open' }).click();
  assert.equal(await nativePage.locator('output').textContent(), 'Checking');
  const initial = await nativePage.evaluate(() => Reflect.get(window, 'nativeLinks'));
  assert.deepEqual(initial, []);
  await nativePage.evaluate((value) => Reflect.get(window, 'releaseFollow')(value), source);
  await nativePage.getByText('on', { exact: true }).waitFor();
  assert.equal(context.pages().length, 2);
  const links = await nativePage.evaluate(() => Reflect.get(window, 'nativeLinks'));
  assert.deepEqual(links, [
    { command: 'plugin:session-links|open', input: { url: bridge.replace('https:', 'claude:') } },
  ]);
  const publication = await context.newPage();
  publication.on('pageerror', (error) => console.log(error.stack));
  publication.on('console', (message) => { if (message.type() === 'error') console.log(message.text()); });
  publication.setDefaultTimeout(5_000);
  await publication.goto(`${origin}/publication`);
  const publicationOpen = publication.getByRole('button', { name: 'Open session: Desktop worker' });
  const publicationClick = async (state: typeof source.remoteControl | 'connecting', link: string | null) => {
    const popupEvent = context.waitForEvent('page');
    await publicationOpen.click();
    const popup = await popupEvent;
    assert.equal(popup.url(), 'about:blank');
    await publication.waitForFunction(() => typeof Reflect.get(window, 'releaseFollow') === 'function');
    if (state === 'connecting') {
      const closed = popup.waitForEvent('close');
      await publication.evaluate((result) => Reflect.get(window, 'releaseFollow')(result), { remoteControl: state, link });
      await closed;
      await publication.getByText('Open · Connecting', { exact: true }).waitFor();
    } else {
      await publication.evaluate((result) => Reflect.get(window, 'releaseFollow')(result), { remoteControl: state, link });
      await popup.getByText('Confirmed Desktop bridge').waitFor();
      assert.equal(popup.url(), bridge);
      await popup.close();
    }
  };
  await publicationClick('on', bridge);
  await publicationClick('connecting', null);
  assert.equal(await publicationOpen.textContent(), 'Open · Connecting');
  assert.equal(await publication.locator('body').getAttribute('data-follows'), '2');
  assert.deepEqual(routes, [bridge, bridge]);
  const matter = await context.newPage();
  matter.on('pageerror', (error) => console.log(error.stack));
  const cardOpeners = {};
  for (const [card, count] of [['same', 1], ['other', 2], ['no-link', 1]] as const) {
    await matter.goto(`${origin}/publication?card=${card}`);
    const openers = matter.getByRole('button', { name: /^Open / });
    await openers.first().waitFor({ timeout: 5_000 });
    cardOpeners[card] = await openers.count();
    assert.equal(cardOpeners[card], count, `Open buttons for the ${card} worker fixture`);
    if (card === 'same') {
      const popupEvent = context.waitForEvent('page');
      await openers.first().click();
      const popup = await popupEvent;
      await matter.waitForFunction(() => typeof Reflect.get(window, 'releaseFollow') === 'function');
      await matter.evaluate((link) => Reflect.get(window, 'releaseFollow')({ remoteControl: 'on', link }), bridge);
      await popup.getByText('Confirmed Desktop bridge').waitFor();
      assert.equal(popup.url(), bridge);
      assert.equal(await matter.locator('body').getAttribute('data-opened'), null);
      await popup.close();
    }
  }
  const evidence = {
    trustedBrowserClicks: 3,
    blankTabOpenerCleared: true,
    browserNavigations: 1,
    publicationFollows: 2,
    publicationNavigations: routes.length - 1,
    cardOpeners,
    unusedTabClosed: true,
    blockedPopupPreservedOn: true,
    nativeHandoffs: links.length,
    nativePopups: 0,
  };
  mkdirSync(join(run, 'evidence'));
  writeFileSync(join(run, 'evidence/open.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
} finally {
  await browser?.close();
  server.stop(true);
}
