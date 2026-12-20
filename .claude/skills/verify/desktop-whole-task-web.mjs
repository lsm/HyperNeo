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
    { name: 'phone', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
    { name: 'desktop', viewport: { width: 1400, height: 960 } },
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
      await page.screenshot({ path: join(run, `evidence/whole-task-failure-${view.name}.png`) });
      throw error;
    });
    await request.scrollIntoViewIfNeeded();
    const card = page.locator(`[data-ask-question="${questionId}"]`).locator('visible=true').first();
    const task = card.getByRole('radio', { name: /^Whole task/ });
    const step = card.getByRole('radio', { name: /^Step by step/ });
    assert.equal(await task.count(), before ? 0 : 1, `${view.name}: Whole task choice`);
    assert.equal(await step.count(), before ? 0 : 1, `${view.name}: Step by step choice`);
    if (!before) {
      assert.equal(await task.isChecked(), true, `${view.name}: Whole task selected`);
      assert.equal(await step.isChecked(), false, `${view.name}: Step by step not selected`);
    }
    await page.screenshot({
      path: join(run, `evidence/whole-task-${phase}-${view.name}.png`),
      animations: 'disabled',
    });
    if (view.name === 'desktop') {
      await card.getByRole('button', { name: 'Confirm', exact: true }).click();
      await card.waitFor({ state: 'detached', timeout: 15000 });
      console.log('Pressed yes on the desktop card.');
    }
    await page.close();
  }
  console.log(`Observed the ${phase} desktop proposal card in 2 views.`);
} finally {
  await browser.close();
}
