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
  const page = await browser.newPage({ storageState, viewport: { width: 1280, height: 950 } });
  page.setDefaultTimeout(15000);
  await page.addInitScript(() => {
    window.__invokes = [];
    window.__focused = false;
    window.__TAURI_INTERNALS__ = {
      invoke: async (command, args) => {
        window.__invokes.push({ command, args });
        return null;
      },
    };
    document.hasFocus = () => window.__focused;
  });
  const notices = () =>
    page.evaluate(() => window.__invokes.filter(({ command }) => command.startsWith('plugin:notification')));
  try {
    await page.goto(fixture.url);
    await (await revealAsk(page, fixture.askId)).locator(`[data-ask-question="${fixture.first}"]`).waitFor();
    await page.waitForTimeout(1000);
    assert.deepEqual(await notices(), [], 'a card already open at load posts no banner');
    console.log('PASS load: open card at page load posts no banner');

    const second = await page.evaluate(async () => (await fetch('/fixture/next')).json());
    await page.waitForFunction(() => window.__invokes.some(({ command }) => command === 'plugin:notification|notify'));
    await page.waitForTimeout(500);
    const posted = await notices();
    assert.deepEqual(posted, [
      { command: 'plugin:notification|notify', args: { options: { title: `Approve: ${second.action.summary}` } } },
    ]);
    console.log(`PASS banner: ${JSON.stringify(posted[0].args.options)}`);

    await page.evaluate(() => {
      window.__focused = true;
      window.dispatchEvent(new Event('focus'));
    });
    const opened = page.locator(`#neo-ref-question-${second.id}[data-card-reply-focus="true"]`);
    await opened.waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.id), `neo-ref-question-${second.id}`);
    await page.waitForTimeout(500);
    const box = await opened.boundingBox();
    assert(box && box.y >= 0 && box.y < 950, `card in view: ${JSON.stringify(box)}`);
    await page.screenshot({ path: `${run}/evidence/banner-opened-card.png` });
    console.log(`PASS click: focusing the window opens card ${second.id} in view`);
  } catch (error) {
    writeFileSync(`${run}/evidence/browser-failure.txt`, await page.locator('body').innerText());
    await page.screenshot({ path: `${run}/evidence/browser-failure.png` });
    throw error;
  }
} finally {
  await browser.close();
}
