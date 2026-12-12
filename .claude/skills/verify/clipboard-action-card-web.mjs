import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';
import { revealAsk } from './queue-ask.mjs';

const run = process.argv[2];
const fixture = JSON.parse(await new Response(process.stdin).text());
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER || undefined });
try {
  const storageState = await pairMessageCopyBrowser(browser, fixture);
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ storageState, viewport: { width, height: 950 }, hasTouch: width === 390 });
    page.setDefaultTimeout(10000);
    try {
      await page.goto(fixture.url);
      if (width === 390) {
        await page.getByRole('button', { name: /^Your work/ }).tap();
        await page.locator('#neo-preview-work-panel.is-open').evaluate(async (panel) => {
          await Promise.all(panel.getAnimations().map((animation) => animation.finished));
        });
      }
      const card = (await revealAsk(page, fixture.askId)).locator(`[data-ask-question="${fixture.id}"]`);
      await card.getByRole('button', { name: 'Approve', exact: true }).waitFor();
      const text = await card.innerText();
      for (const line of fixture.lines) assert(text.includes(line), line);
      assert(!text.includes(fixture.secret));
      assert.equal(await card.getByRole('button', { name: "Don't approve", exact: true }).count(), 1);
      const bounds = await card.boundingBox();
      assert(bounds.x >= 0 && bounds.x + bounds.width <= width + 1, JSON.stringify({ width, bounds }));
      await card.screenshot({ path: `${run}/evidence/clipboard-card-${width}.png` });
    } catch (error) {
      writeFileSync(`${run}/evidence/browser-failure.txt`, await page.locator('body').innerText());
      await page.screenshot({ path: `${run}/evidence/browser-failure.png` });
      throw error;
    } finally {
      await page.close();
    }
  }
  console.log('PASS browser: 1280px and 390px clipboard card shows stored facts and fits');
} finally {
  await browser.close();
}
