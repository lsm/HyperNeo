import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';

const [phase, directory, port] = process.argv.slice(2);
const run = realpathSync(directory);
const verify = fileURLToPath(new URL('.', import.meta.url));
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.notEqual(port, '8399');

const diagram = 'flowchart LR\n  A[Document] --> B[Preview]\n  B --> C[Diagram]';
const math = 'flowchart LR\n  M["$$x^2$$"]';
const invalid = 'this is not a diagram';
const tooLarge = `flowchart LR\n  A[Size limit]\n${'%% bounded fixture\n'.repeat(3000)}`;
const probes = [
  ['poster', '<video poster="/mermaid-policy-probe/poster.png"></video>'],
  ['image', '<img src="/mermaid-policy-probe/image.png">'],
  ['video', '<video src="/mermaid-policy-probe/video.mp4" preload="auto"></video>'],
];
const fence = (source) => `\`\`\`mermaid\n${source}\n\`\`\`\n`;
const markdown = [
  '# Document preview fixture',
  fence(diagram),
  fence(math),
  ...probes.map(([name, label]) => fence(`flowchart LR\n  A['${name}'] --> B["${label.replaceAll('"', "'")}"]`)),
  fence(invalid),
  fence(tooLarge),
].join('\n\n');

function runBun(script, args) {
  return execFileSync('bun', [join(verify, script), ...args], { encoding: 'utf8' });
}

if (phase === 'seed') {
  runBun('preview-register.ts', [run, 'seed']);
  writeFileSync(join(run, 'workspace', 'architecture.md'), markdown);
  const fixture = JSON.parse(runBun('legacy-attachment-fixture.ts', [
    run,
    JSON.stringify({
      requestId: crypto.randomUUID(),
      context: { kind: 'todo', id: 'todo' },
      path: 'architecture.md',
      title: 'Artifact architecture',
    }),
  ]));
  assert(fixture.accepted, JSON.stringify(fixture));
  writeFileSync(join(run, 'artifact-id'), fixture.artifact.artifactId);
  process.exit(0);
}

assert.equal(phase, 'web');
assert.equal(process.env.VERIFY_PORT, port);
const artifactId = readFileSync(join(run, 'artifact-id'), 'utf8');
const pair = JSON.parse(runBun('rpc.ts', [
  'device.pair.create',
  JSON.stringify({ kind: 'human', name: 'Synthetic artifact preview browser' }),
])).reply;
assert(!pair.error);
const base = `http://127.0.0.1:${port}`;
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = process.env.VERIFY_BROWSER_WS
  ? await chromium.connect(process.env.VERIFY_BROWSER_WS)
  : await chromium.launch({
      headless: true,
      ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
    });
const evidence = { requests: [], violations: [], widths: [], hiddenMountRecovered: false };
try {
  const storageState = await pairMessageCopyBrowser(browser, {
    pairBase: base,
    pairCode: (pair.value ?? pair).code,
  });
  for (const width of [1280, 390]) {
    const context = await browser.newContext({ storageState, viewport: { width, height: 900 } });
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin === base && !url.pathname.startsWith('/mermaid-policy-probe/')) {
        return route.continue();
      }
      evidence.requests.push(url.href);
      return route.abort();
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => console.error(error.message));
    if (width === 1280) {
      await page.addInitScript(() => {
        document.addEventListener('DOMContentLoaded', () => {
          const style = document.createElement('style');
          style.id = 'verify-hidden-preview';
          style.textContent = 'section[aria-label="File preview"] { display: none !important }';
          document.head.append(style);
        });
      });
    }
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (event) => {
        if (event.blockedURI.includes('/mermaid-policy-probe/')) {
          console.info('mermaid-csp-probe', event.effectiveDirective, event.blockedURI);
        }
      });
    });
    page.on('console', (message) => {
      if (message.text().startsWith('mermaid-csp-probe ')) evidence.violations.push(message.text());
    });
    await page.goto(`${base}/neo?artifact=${encodeURIComponent(artifactId)}`);
    const preview = page.locator('section[aria-label="File preview"]');
    try {
      await preview.getByText('Document preview fixture', { exact: true })
        .waitFor({ state: 'attached', timeout: 8000 });
    } catch (error) {
      console.error((await preview.innerText()).slice(0, 300));
      throw error;
    }
    const diagrams = page.locator('iframe[title="Mermaid diagram"]');
    const iframe = diagrams.first();
    if (width === 1280) {
      await iframe.waitFor({ state: 'attached' });
      assert.equal(await iframe.isVisible(), false);
      await page.waitForTimeout(11_000);
      await page.locator('#verify-hidden-preview').evaluate((style) => style.remove());
    }
    try {
      await iframe.waitFor({ state: 'visible', timeout: 8000 });
      await iframe.contentFrame().locator('svg').getByText('Diagram', { exact: true }).waitFor({ timeout: 8000 });
    } catch (error) {
      const source = await page.locator('pre').evaluateAll((blocks) =>
        blocks.map((block) => block.outerHTML.slice(0, 160))
      );
      console.error(`Preview diagram frames: ${await diagrams.count()}, source: ${JSON.stringify(source)}`);
      throw error;
    }
    assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts');
    assert.equal(await iframe.contentFrame().locator('body').evaluate(() => self.origin), 'null');
    await page.locator('pre code.language-mermaid').filter({ hasText: 'A[Document]' }).waitFor({ state: 'hidden' });
    if (width === 1280) evidence.hiddenMountRecovered = true;
    for (const [name] of probes) {
      await page.locator('pre code.language-mermaid').filter({ hasText: `/mermaid-policy-probe/${name}.` }).waitFor({ state: 'hidden' });
    }
    await page.locator('pre code.language-mermaid').filter({ hasText: invalid }).waitFor();
    await page.locator('pre code.language-mermaid').filter({ hasText: 'A[Size limit]' }).waitFor();
    await page.waitForFunction(() => document.querySelectorAll('iframe[title="Mermaid diagram"]').length === 5);
    for (let index = 0; index < 5; index += 1) {
      const diagram = diagrams.nth(index).contentFrame();
      await diagram.locator('svg').waitFor();
      assert.equal(await diagram.locator('img, image, video, source, foreignObject').count(), 0);
    }
    assert.equal(await diagrams.nth(1).contentFrame().locator('svg [role="math"]').count(), 1);
    assert.deepEqual(evidence.requests, []);
    assert.deepEqual(evidence.violations, []);
    await page.screenshot({ path: join(run, 'evidence', `mermaid-preview-${width}.png`) });
    await page.getByRole('button', { name: 'Source', exact: true }).click();
    assert.equal(await diagrams.count(), 0);
    assert.equal(await page.locator('pre').innerText(), markdown);
    evidence.widths.push(width);
    await context.close();
  }
} finally {
  await browser.close();
  writeFileSync(join(run, 'evidence', 'mermaid-preview.json'), JSON.stringify(evidence, null, 2));
}
console.log(JSON.stringify(evidence));
