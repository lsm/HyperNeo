import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';
import { revealAsk } from './queue-ask.mjs';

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
  const page = await browser.newPage({ storageState, viewport: { width: 1280, height: 900 } });
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort()
  );
  await page.goto(`http://127.0.0.1:${port}/neo`);
  const ask = await revealAsk(page, 'ask');
  const protectedCard = ask.locator('[data-ask-question="ordinary"]');
  await protectedCard.getByRole('button', { name: 'Confirm note' }).waitFor();
  assert.equal(await protectedCard.getByRole('button', { name: /discard/i }).count(), 0);
  const card = ask.locator('[data-ask-question="legacy"]');
  const discard = card.getByRole('button', { name: 'Discard misplaced card' });
  await discard.click();
  const dialog = page.getByRole('dialog', { name: 'Discard misplaced card' });
  await dialog.getByText('The pull request will still require its normal approvals.', { exact: false }).waitFor();
  await page.screenshot({ path: `${run}/evidence/discard-dialog.png`, animations: 'disabled' });
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  assert(await discard.isVisible());
  await discard.click();
  await dialog.getByRole('button', { name: 'Discard misplaced card' }).click();
  await discard.waitFor({ state: 'detached' });
} finally {
  await browser.close();
}
