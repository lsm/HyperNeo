import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';

const [port, daemonPort, run] = process.argv.slice(2);
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.VERIFY_BROWSER || undefined,
});
const observed = {};
let page;
try {
  const storageState = await pairMessageCopyBrowser(browser, {
    pairBase: `http://127.0.0.1:${daemonPort}`,
    pairCode: readFileSync(0, 'utf8'),
  });
  page = await browser.newPage({ storageState, viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(15_000);
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort()
  );
  await page.goto(`http://127.0.0.1:${port}/neo`);
  const publication = page
    .locator('[data-public-entry]')
    .filter({ hasText: 'Inspect the synthetic session' });
  await publication.getByRole('button', { name: /^Open/ }).click();
  const pane = page.locator('.neo-session-pane');
  const summary = pane.getByRole('button', { name: /Working.*tool calls/ });
  await summary.waitFor();
  const prompt = pane.getByText('Original prompt before sixty tools', { exact: true });
  observed.promptCount = await prompt.count();
  observed.summary = await summary.innerText();
  observed.earlierButton = await pane
    .getByRole('button', { name: 'Load earlier messages' })
    .count();
  await page.screenshot({ path: `${run}/evidence/session-window.png`, animations: 'disabled' });
  console.log(JSON.stringify(observed));
  assert.equal(observed.promptCount, 1, 'The original prompt must appear in the first page');
  assert.match(observed.summary, /60 tool calls · 60 thinking/);
  await summary.click();
  assert.equal(await pane.getByRole('button', { name: /^Read sample-\d+\.txt$/ }).count(), 60);
} finally {
  writeFileSync(`${run}/evidence/observed.json`, JSON.stringify(observed, null, 2));
  if (page && !observed.summary)
    await page.screenshot({ path: `${run}/evidence/unexpected-screen.png` });
  await browser.close();
}
