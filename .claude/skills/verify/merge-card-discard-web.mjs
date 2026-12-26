import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';
import { revealAsk } from './queue-ask.mjs';
import { en } from '../../../packages/web/src/lib/i18n/en.ts';
import { zhHans } from '../../../packages/web/src/lib/i18n/zh-Hans.ts';

const [port, daemonPort, run, , phase] = process.argv.slice(2);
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
  if (phase === 'standalone' || phase === 'refusal') {
    const locale = phase === 'refusal' ? 'zh-CN' : 'en-US';
    const catalog = phase === 'refusal' ? zhHans : en;
    const page = await browser.newPage({ storageState, locale, viewport: { width: 1280, height: 900 } });
    await page.route('**/*', (route) =>
      new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort()
    );
    await page.goto(`http://127.0.0.1:${port}/neo`);
    const queue = page.locator('[data-human-queue]:visible');
    const card = queue.locator('[data-ask-question]').filter({
      hasText: 'Merge the standalone project change?',
    });
    const merge = card.getByRole('button', { name: 'Merge', exact: true });
    await merge.waitFor();
    assert(await card.getByRole('button', { name: catalog['question.cancelCard'], exact: true }).isVisible());
    assert.equal(await card.locator('input, textarea').count(), 0);
    assert.equal(await card.evaluate((node) => node.closest('[data-queue-ask]')), null);
    const reason = page.getByText(/merge_card_scope_conflict|merge_card_untracked/);
    assert.equal(await reason.count(), 0);
    if (phase === 'refusal') {
      const notice = page.getByText(catalog['todo.controlFailed'], { exact: true });
      await merge.click();
      await notice.or(reason).first().waitFor();
      await page.screenshot({ path: `${run}/evidence/refused-answer.png`, animations: 'disabled' });
      assert.equal(await reason.count(), 0);
      assert(await notice.isVisible());
      assert.equal(await page.getByRole('link', { name: catalog['live.settingsLink'] }).count(), 0);
      assert.equal(await page.getByRole('button', { name: catalog['live.reconnect'], exact: true }).count(), 0);
      assert(await merge.isEnabled());
    } else {
      await page.screenshot({ path: `${run}/evidence/standalone-approval.png`, animations: 'disabled' });
      await merge.click();
      await card.waitFor({ state: 'detached' });
    }
  } else for (const [locale, catalog] of [['en-US', en], ['zh-CN', zhHans]]) {
    const page = await browser.newPage({ storageState, locale, viewport: { width: 1280, height: 900 } });
    await page.route('**/*', (route) =>
      new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort()
    );
    await page.goto(`http://127.0.0.1:${port}/neo`);
    const ask = await revealAsk(page, 'ask');
    const protectedCard = ask.locator('[data-ask-question]').filter({
      has: page.getByRole('button', { name: 'Confirm note' }),
    });
    const remove = catalog['question.cancelCard'];
    await protectedCard.getByRole('button', { name: 'Confirm note' }).waitFor();
    assert.equal(await protectedCard.getByRole('button', { name: remove, exact: true }).count(), 1);
    const card = ask.locator('[data-ask-question="legacy"]');
    await card.getByRole('button', { name: '\u5408\u5e76', exact: true }).waitFor();
    const discard = card.getByRole('button', { name: remove, exact: true });
    await discard.click();
    const dialog = page.getByRole('dialog', { name: remove, exact: true });
    const confirmation = catalog['question.cancelMessage'].replace('{question}', 'Merge project change?');
    await dialog.getByText(confirmation).waitFor();
    await page.screenshot({
      path: `${run}/evidence/discard-dialog-${locale}.png`, animations: 'disabled',
    });
    if (locale === 'en-US') {
      await dialog.getByRole('button', { name: catalog['question.keepCard'] }).click();
      assert(await discard.isVisible());
    } else {
      await dialog.getByRole('button', { name: catalog['question.cancelCard'], exact: true }).click();
      await discard.waitFor({ state: 'detached' });
    }
    await page.close();
  }
} finally {
  await browser.close();
}
