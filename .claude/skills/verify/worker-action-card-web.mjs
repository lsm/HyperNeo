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
        assert(await page.evaluate(() => matchMedia('(pointer: coarse)').matches));
        await page.getByRole('button', { name: /^Your work/ }).tap();
        await page.locator('#neo-preview-work-panel.is-open').evaluate(async (panel) => {
          await Promise.all(panel.getAnimations().map((animation) => animation.finished));
        });
      }
      const ask = await revealAsk(page, fixture.askId);
      const card = ask.locator(`[data-ask-question="${fixture.id}"]`);
      const approve = card.getByRole('button', { name: 'Approve', exact: true });
      await approve.waitFor();
      assert((await card.innerText()).includes(fixture.summary));
      assert((await card.innerText()).includes(fixture.chrome));
      assert((await card.innerText()).includes(fixture.tool));
      assert((await card.innerText()).includes(fixture.token));
      assert((await card.textContent()).includes(fixture.exactText));
      for (const text of [fixture.windowTitle, fixture.recipient, fixture.draft])
        assert((await card.innerText()).includes(text), text);
      assert.equal(await card.getByText('Earlier transcript message').count(), 0);
      assert.equal(await card.locator('strong').filter({ hasText: /^Message$/ }).count(), 1);
      assert.equal(await card.locator('dd strong').count(), 0);
      assert.equal(await card.getByRole('button', { name: "Don't approve", exact: true }).count(), 1);
      assert.equal(await card.getByRole('button', { name: 'Reply in chat', exact: true }).count(), 0);
      const bounds = await card.boundingBox();
      assert(bounds.x >= 0 && bounds.x + bounds.width <= width + 1, JSON.stringify({ width, bounds }));
      await card.screenshot({ path: `${run}/evidence/action-card-${width}.png` });
      if (width === 390) {
        await approve.tap();
        await approve.waitFor({ state: 'hidden' });
      }
    } catch (error) {
      writeFileSync(`${run}/evidence/browser-failure.txt`, await page.locator('body').innerText());
      await page.screenshot({ path: `${run}/evidence/browser-failure.png` });
      throw error;
    } finally {
      await page.close();
    }
  }
  console.log('PASS browser: 1280px and 390px, exact target and unformatted text, button answer');
} finally {
  await browser.close();
}
