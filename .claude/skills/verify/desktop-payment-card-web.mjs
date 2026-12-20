import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';
import { revealAsk } from './queue-ask.mjs';

const fixture = JSON.parse(await new Response(process.stdin).text());
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER || undefined });
try {
  const storageState = await pairMessageCopyBrowser(browser, fixture);
  const page = await browser.newPage({ storageState, viewport: { width: 1280, height: 950 } });
  page.setDefaultTimeout(15000);
  try {
    await page.goto(fixture.url);
    const card = (await revealAsk(page, fixture.askId)).locator(`[data-ask-question="${fixture.id}"]`);
    await card.waitFor();
    await page.waitForTimeout(500);
    await page.screenshot({ path: fixture.shot });
    const text = await card.innerText();
    for (const line of fixture.shown) assert(text.includes(line), `${line} is on the card: ${text}`);
    await card.getByRole('button', { name: 'Approve', exact: true }).click();
    await page.waitForTimeout(2000);
  } catch (error) {
    await page.screenshot({ path: fixture.shot.replace('.png', '-failure.png') });
    throw error;
  }
} finally {
  await browser.close();
}
