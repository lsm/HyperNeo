import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';
const { chromium } = createRequire(import.meta.url)('playwright');
const fixture = JSON.parse(readFileSync(process.argv[2], 'utf8'));
let page;
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.VERIFY_BROWSER,
});
try {
  const storageState = await pairMessageCopyBrowser(browser, fixture);
  const context = await browser.newContext({ storageState });
  page = await context.newPage();
  page.on('pageerror', (error) => console.error('Browser error', error.message));
  await page.goto(fixture.url);
  const region = page.getByRole('region', { name: 'Fast replies', exact: true });
  const toggle = region.getByRole('checkbox', { name: 'Fast replies' });
  assert.equal(await toggle.isChecked(), false);
  await toggle.click();
  assert.equal(await page.getByRole('dialog').count(), 0);
  await region.getByText('front-fixture', { exact: true }).waitFor();
  assert.equal(await toggle.isChecked(), true);
  await region.getByRole('button', { name: 'Choose fast reply model', exact: true }).click();
  const picker = region.getByRole('group', { name: 'Choose fast reply model', exact: true });
  assert.equal(await page.getByRole('dialog').count(), 0);
  await picker.getByRole('button', { name: 'coordinator-fixture', exact: true }).click();
  await picker.waitFor({ state: 'detached' });
  await region.getByText('coordinator-fixture', { exact: true }).waitFor();
  await page.reload();
  await region.getByText('coordinator-fixture', { exact: true }).waitFor();
  assert.equal(await toggle.isChecked(), true);
  await page.evaluate(async () => {
    await Promise.all(
      document
        .getAnimations()
        .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
        .map((animation) => animation.finished)
    );
  });
  await page.screenshot({ path: `${fixture.evidence}/front-model.png`, fullPage: true });
  writeFileSync(
    `${fixture.evidence}/browser.json`,
    JSON.stringify({ passed: true, persistedAfterReload: true, inlinePicker: true })
  );
  await context.close();
} catch (error) {
  if (page) {
    writeFileSync(
      `${fixture.evidence}/browser-failure.txt`,
      await page.locator('body').innerText()
    );
    await page.screenshot({ path: `${fixture.evidence}/browser-failure.png`, fullPage: true });
  }
  throw error;
} finally {
  await browser.close();
}
