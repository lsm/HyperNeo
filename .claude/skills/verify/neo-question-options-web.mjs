import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';

const [port, daemonPort, run] = process.argv.slice(2);
const { id, before } = JSON.parse(readFileSync(join(run, 'evidence/browser-input.json'), 'utf8'));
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
  for (const width of [1400, 390]) {
    const page = await browser.newPage({
      storageState, locale: 'en-US', hasTouch: width === 390, viewport: { width, height: 900 },
    });
    await page.route('**/*', (route) =>
      new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort()
    );
    await page.goto(`http://127.0.0.1:${port}/neo`);
    if (width === 390) await page.getByRole('button', { name: /^Your work/ }).click();
    const card = page.locator(`[data-human-queue] [data-ask-question="${id}"]:visible`);
    await card.getByRole('button', { name: /^Open session:/ }).waitFor();
    await card.getByRole('button', { name: 'Reply in chat', exact: true }).waitFor();
    const choices = card.locator('[data-choice-option]');
    if (!before) await choices.last().waitFor();
    assert.equal(await choices.count(), before ? 0 : 2);
    await card.screenshot({ path: join(run, `evidence/focused-question-${width}.png`), animations: 'disabled' });
    if (!before && width === 1400) {
      await card.getByRole('button', { name: 'Reply in chat', exact: true }).click();
      const quote = page.getByRole('region', { name: 'Replying to Neo: Review the discussion now?' });
      await quote.waitFor();
      const composer = page.getByRole('textbox', { name: 'Message Neo', exact: true });
      await composer.fill('I have a question about the draft.');
      await composer.press('Enter');
      await page.locator('[data-public-entry].neo-message-user')
        .getByText('I have a question about the draft.', { exact: true }).waitFor();
      await card.waitFor();
    }
    if (!before && width === 390) {
      assert(await page.evaluate(() => matchMedia('(pointer: coarse)').matches));
      await choices.filter({ hasText: 'Continue here' }).tap();
      await card.waitFor({ state: 'hidden' });
    }
    await page.close();
  }
  console.log('PASS: focused question rendered at desktop and mobile widths');
} finally {
  await browser.close();
}
