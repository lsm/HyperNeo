import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';

const [port, daemonPort, run] = process.argv.slice(2);
const { declined, approved, superseded } = JSON.parse(readFileSync(join(run, 'browser-cards.json'), 'utf8'));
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
  const page = await browser.newPage({ storageState, locale: 'en-US', viewport: { width: 1400, height: 960 } });
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort()
  );
  await page.goto(`http://127.0.0.1:${port}/neo`);
  const card = (id) => page.locator(`#neo-ref-question-${id}`);
  const no = card(declined).getByRole('button', { name: 'Skip', exact: true });
  const yes = card(approved).getByRole('button', { name: 'Start', exact: true });
  try {
    await no.waitFor({ timeout: 15000 });
    await yes.waitFor({ timeout: 15000 });
    await card(approved).getByText('Review the December notes?', { exact: false }).first().waitFor();
    await card(approved).getByRole('button', { name: 'Skip', exact: true }).waitFor();
    assert.equal(await card(superseded).count(), 0);
    await page.screenshot({ path: join(run, 'evidence/proposals-before.png'), animations: 'disabled' });
    await no.click();
    await no.waitFor({ state: 'hidden' });
    await yes.click();
    await yes.waitFor({ state: 'hidden' });
    await page.getByText('Review notes', { exact: true }).waitFor();
    assert.equal(await page.getByText('Organize drafts', { exact: true }).count(), 0);
    await page.screenshot({ path: join(run, 'evidence/proposals-after.png'), animations: 'disabled' });
  } catch (error) {
    await page.screenshot({ path: join(run, 'evidence/proposals-browser-failure.png') });
    throw error;
  }
} finally {
  await browser.close();
}
