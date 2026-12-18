import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';
import { revealAsk } from './queue-ask.mjs';

const run = process.argv[2];
const fixture = JSON.parse(await new Response(process.stdin).text());
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ executablePath: process.env.VERIFY_BROWSER || undefined });
try {
  const storageState = await pairMessageCopyBrowser(browser, fixture);
  const page = await browser.newPage({ storageState, viewport: { width: 1200, height: 800 } });
  page.setDefaultTimeout(10000);
  const answers = [];
  page.on('websocket', socket => socket.on('framesent', ({ payload }) => {
    const frame = JSON.parse(payload.toString());
    if (frame.data?.name === 'neo.question.answer') answers.push(frame.data.input);
  }));
  await page.goto(fixture.url);
  const ask = await revealAsk(page, fixture.askId);
  const card = ask.locator(`[data-ask-question="${fixture.id}"]`);
  const button = card.getByRole('button', { name: fixture.answer.answer[0], exact: true });
  await button.waitFor();
  const dialogs = [];
  page.on('dialog', async dialog => {
    dialogs.push([dialog.type(), dialog.message()]);
    if (dialogs.length === 1) await dialog.dismiss();
    else await dialog.accept();
  });
  const expected = [];
  if (fixture.answer.confirmedCombined) {
    assert((await card.innerText()).includes(fixture.confirmText));
    await card.screenshot({ path: `${run}/evidence/combined.png` });
    await page.evaluate(() => {
      window.__TAURI_INTERNALS__ = {
        invoke: async () => { throw new Error('Plugin not found'); },
      };
    });
    await button.click();
    const notice = page.getByRole('alert').filter({ hasText: 'Update HyperNeo Desktop' });
    await page.getByRole('alert').first().waitFor();
    await page.screenshot({ path: `${run}/evidence/older-desktop.png`, animations: 'disabled' });
    assert.equal(await notice.count(), 1);
    assert(await button.isEnabled());
    assert.equal(answers.length, 0);
    assert.equal(dialogs.length, 0);
    console.log('PASS unavailable Desktop command: update notice=1 answers=0 dialogs=0');
    await page.reload();
    await revealAsk(page, fixture.askId);
    await button.click();
    expected.push(['confirm', fixture.confirmText]);
    assert.deepEqual(dialogs, expected);
    assert.equal(answers.length, 0);
    assert(await button.isEnabled());
    expected.push(['confirm', fixture.confirmText]);
  }
  await button.click();
  await button.waitFor({ state: 'hidden' });
  assert.deepEqual(dialogs, expected);
  assert.deepEqual(answers, [fixture.answer]);
  console.log('PASS browser', fixture.answer.answer[0], 'native dialogs=' + dialogs.length, 'answers=' + answers.length);
} finally {
  await browser.close();
}
