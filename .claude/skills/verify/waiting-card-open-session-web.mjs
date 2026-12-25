import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';
import { sessionTitle } from './session-pane-web.mjs';

const [port, daemonPort, run] = process.argv.slice(2);
const { chromium } = createRequire(import.meta.url)(process.env.VERIFY_PLAYWRIGHT || 'playwright');
const cards = JSON.parse(readFileSync(`${run}/cards.json`, 'utf8'));
const browser = await chromium.launch({
  headless: true,
  ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
});
try {
  const storageState = await pairMessageCopyBrowser(browser, {
    pairBase: `http://127.0.0.1:${daemonPort}`,
    pairCode: readFileSync(0, 'utf8'),
  });
  const page = await browser.newPage({ storageState, viewport: { width: 1440, height: 1000 } });
  await page.goto(`http://127.0.0.1:${port}/neo`);
  const card = (id) => page.locator(`[data-ask-question="${cards[id].id}"]:visible`).first();
  await card('running').waitFor();
  assert.equal(await card('running').getByRole('button', { name: /^Open session:/ }).count(), 0);
  await card('prompt').waitFor();
  await page.screenshot({ path: `${run}/evidence/waiting-cards.png`, fullPage: true });
  await card('blocked')
    .getByRole('button', { name: 'Open session: Worker blocked', exact: true })
    .click();
  await sessionTitle(page, { name: 'HyperNeo · Worker blocked', exact: true }).waitFor();
  await page.screenshot({ path: `${run}/evidence/waiting-card-opened.png`, fullPage: true });
} finally {
  await browser.close();
}
