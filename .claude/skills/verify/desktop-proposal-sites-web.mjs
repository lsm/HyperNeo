import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';

const [port, daemonPort, run] = process.argv.slice(2);
const { questionId, before } = JSON.parse(readFileSync(join(run, 'browser-card.json'), 'utf8'));
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({
  headless: true,
  ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
});
const phase = before ? 'before' : 'after';
try {
  const storageState = await pairMessageCopyBrowser(browser, {
    pairBase: `http://127.0.0.1:${daemonPort}`,
    pairCode: readFileSync(0, 'utf8'),
  });
  for (const view of [
    { name: 'desktop', viewport: { width: 1400, height: 960 } },
    { name: 'phone', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
  ]) {
    const page = await browser.newPage({ storageState, locale: 'en-US', ...view });
    await page.route('**/*', (route) =>
      new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort()
    );
    await page.goto(`http://127.0.0.1:${port}/neo`);
    const request = page.getByText('Order a box of printer paper?').locator('visible=true').first();
    await page.waitForTimeout(1500);
    if (!(await request.count())) await page.getByRole('button', { name: /^your work/i }).click();
    await request.waitFor({ timeout: 15000 }).catch(async (error) => {
      await page.screenshot({ path: join(run, `evidence/proposal-sites-failure-${view.name}.png`) });
      throw error;
    });
    await request.scrollIntoViewIfNeeded();
    const text = await page.locator('body').innerText();
    assert(text.includes('Safari'), `${view.name}: no Safari on the card`);
    const shown = text.includes('Safari (https://shop.example, https://pay.example), 1Password.');
    assert.equal(shown, !before, `${view.name} card sites shown: ${shown}`);
    assert.equal(text.includes(questionId), false);
    await page.screenshot({
      path: join(run, `evidence/proposal-sites-${phase}-${view.name}.png`),
      animations: 'disabled',
    });
    await page.close();
  }
  console.log(`Observed the ${phase} proposal card in 2 views.`);
} finally {
  await browser.close();
}
