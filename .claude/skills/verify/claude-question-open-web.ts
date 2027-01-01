import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const { chromium } = createRequire(import.meta.url)('playwright');
const run = process.argv.at(-1)!;
const entry = join(run, 'question-card.ts');
const checked = 'https://claude.ai/code/session_SyntheticPermission';
const appLink = checked.replace('https:', 'claude:');
const localLink = 'claude://claude.ai/epitaxy/local_fixture';
mkdirSync(join(run, 'evidence'));
writeFileSync(entry, `
import { h, render } from ${JSON.stringify(Bun.resolveSync('preact', resolve('packages/web')))};
import { QuestionBox } from ${JSON.stringify(resolve('packages/web/src/neo/NeoAskTodos.tsx'))};
import { connectionManager } from ${JSON.stringify(resolve('packages/web/src/lib/connection-manager.ts'))};
const local = new URLSearchParams(location.search).has('local');
const source = { id: 'local_fixture', adapter: 'claude-desktop',
  ...(local ? { sameMachine: true } : { daemon: 'fixture' }),
  name: 'Synthetic worker', label: 'Synthetic worker', link: null, remoteControl: 'on' };
connectionManager.getHub = async () => ({
  request: async (_, { name }) => name === 'neo.session.follow'
    ? { ...source, link: ${JSON.stringify(checked)} }
    : source,
  onEvent() { return () => {}; },
  onConnection() { return () => {}; },
});
render(h(QuestionBox, {
  question: { id: 'permission', kind: 'reply', state: 'open', createdAt: Date.now(),
    text: 'Answer the permission prompt in Claude.', sourceSession: source },
  onAnswer() {}, onOpen() {},
}), document.body);
`);
const bundle = await Bun.build({
  entrypoints: [entry], target: 'browser', tsconfig: 'packages/web/tsconfig.json',
  plugins: [{
    name: 'unused-diagram-assets',
    setup(build) {
      build.onResolve({ filter: /mermaid.*\?(raw|url|worker&url)$/ }, ({ path }) => ({
        path, namespace: 'unused-diagram-assets',
      }));
      build.onLoad({ filter: /.*/, namespace: 'unused-diagram-assets' }, () => ({
        contents: 'export default "";', loader: 'js',
      }));
    },
  }],
});
assert(bundle.success, bundle.logs.map(String).join('\n'));
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(request) {
    if (new URL(request.url).pathname === '/fixture.js')
      return new Response(bundle.outputs[0], { headers: { 'Content-Type': 'text/javascript' } });
    return new Response('<!doctype html><meta charset="utf-8"><body><script type="module" src="/fixture.js"></script>', {
      headers: { 'Content-Type': 'text/html' },
    });
  },
});
const browser = await chromium.launch({ channel: 'chrome' });
const results = [];
try {
  for (const [local, failure] of [
    [false, null], [false, 'Could not open the session app'], [false, 'claude_app_missing'],
    [true, null], [true, 'Could not open the session app'], [true, 'claude_app_missing'],
  ] as const) {
    const page = await browser.newPage();
    try {
      await page.addInitScript((failure: string | null) => {
        const handoffs: string[] = [];
        Reflect.set(window, 'handoffs', handoffs);
        Reflect.set(window, '__TAURI_INTERNALS__', {
          invoke: async (command: string, { url }: { url: string }) => {
            if (command !== 'plugin:session-links|open') return;
            handoffs.push(url);
            if (failure && url.startsWith('claude:')) throw failure;
          },
        });
      }, failure);
      const url = new URL(server.url);
      if (local) url.searchParams.set('local', '');
      await page.goto(url.href);
      const button = page.locator('[data-question-source] button');
      await button.click({ timeout: 5_000 });
      await page.waitForFunction(() => (Reflect.get(window, 'handoffs') as string[]).length > 0);
      await button.and(page.locator(':enabled')).waitFor();
      const links = await page.evaluate(() => Reflect.get(window, 'handoffs') as string[]);
      await page.screenshot({ path: join(run, `evidence/question-${results.length}.png`) });
      results.push({ local, failure, links, tabs: page.context().pages().length });
    } finally {
      await page.context().close();
    }
  }
  console.log(JSON.stringify({ clicks: results.length, results }));
  assert.deepEqual(results.map(({ links }) => links), [
    [appLink], [appLink], [appLink, checked],
    [localLink], [localLink], [localLink, checked],
  ]);
  assert(results.every(({ tabs }) => tabs === 1));
} finally {
  await browser.close();
  server.stop(true);
}
