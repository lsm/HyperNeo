import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';

const [port, daemonPort, run] = process.argv.slice(2);
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({
  headless: true,
  ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
});
try {
  const storageState = await pairMessageCopyBrowser(browser, {
    pairBase: `http://127.0.0.1:${daemonPort}`,
    pairCode: readFileSync(0, 'utf8'),
  });
  const page = await browser.newPage({ storageState, locale: 'en-US', viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(6000);
  await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
  await page.goto(`http://127.0.0.1:${port}/neo`);
  const cards = page.locator('[data-human-queue]:visible [data-ask-question]');
  await cards.first().waitFor();
  const ids = await cards.evaluateAll(nodes => nodes.map(node => node.dataset.askQuestion));
  console.log(ids);
  for (const id of ids) {
    const card = page.locator(`[data-human-queue]:visible [data-ask-question="${id}"]`);
    await card.screenshot({ path: `${run}/evidence/${id}.png`, animations: 'disabled' });
  }
  assert.equal(ids.length, 22);
  for (const id of ids) {
    const card = page.locator(`[data-human-queue]:visible [data-ask-question="${id}"]`);
    const cancel = card.getByRole('button', { name: 'Cancel card', exact: true });
    await cancel.click();
    const dialog = page.getByRole('dialog', { name: 'Cancel card' });
    if (id === ids[0]) {
      await dialog.getByRole('button', { name: 'Keep card' }).click();
      await cancel.click();
    }
    await dialog.getByRole('button', { name: 'Cancel card', exact: true }).click();
    await card.waitFor({ state: 'detached' });
  }
} finally {
  await browser.close();
}
