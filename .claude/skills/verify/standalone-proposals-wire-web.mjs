import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';

const [port, daemonPort, run] = process.argv.slice(2);
const { declined, approved } = JSON.parse(readFileSync(join(run, 'browser-cards.json'), 'utf8'));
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
  const page = await browser.newPage({ storageState, locale: 'en-US', viewport: { width: 1400, height: 960 } });
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort()
  );
  await page.goto(`http://127.0.0.1:${port}/neo`);
  const card = (id) => page.locator(`main [data-chat-question="${id}"]`);
  const no = card(declined).getByRole('button', { name: 'Skip', exact: true });
  const yes = card(approved).getByRole('button', { name: '去做', exact: true });
  try {
    for (const id of [declined, approved]) {
      await page.locator(`#neo-ref-question-${id}`).waitFor({ state: 'attached' });
      await card(id).waitFor({ timeout: 15000 });
      assert.equal(await card(id).count(), 1);
    }
    await no.waitFor({ timeout: 15000 });
    await yes.waitFor({ timeout: 15000 });
    await page.screenshot({ path: join(run, 'evidence/proposals-before.png'), animations: 'disabled' });
    await no.click();
    await no.waitFor({ state: 'hidden' });
    await yes.click();
    await yes.waitFor({ state: 'hidden' });
    await page.getByText('Review notes', { exact: true }).waitFor();
    assert.equal(await page.getByText('Organize drafts', { exact: true }).count(), 0);
    const recap = (id) => page.locator(`main [data-chat-answer="${id}"]`);
    for (const [id, question, label] of [
      [declined, 'Organize the draft files?', 'Skip'],
      [approved, 'Review the notes?', '去做'],
    ]) {
      const row = recap(id);
      await row.getByText(`You chose: ${label}`, { exact: true }).waitFor({ timeout: 5000 });
      assert.equal(await row.count(), 1);
      assert.equal(await row.getByText(`Asked: ${question}`, { exact: true }).count(), 1);
    }
    await page.screenshot({ path: join(run, 'evidence/proposals-after.png'), animations: 'disabled' });
    for (const [id, question, label] of [
      [declined, 'Organize the draft files?', 'Skip'],
      [approved, 'Review the notes?', '去做'],
    ]) {
      await recap(id).click();
      const detail = page.getByRole('dialog', { name: 'Answered' });
      await detail.getByText(question, { exact: true }).waitFor();
      assert.equal(await detail.getByText(label, { exact: true }).count(), 1);
      assert.equal(await detail.getByRole('button', { name: label, exact: true }).count(), 0);
      if (id === approved)
        await page.screenshot({ path: join(run, 'evidence/proposals-answered-detail.png'), animations: 'disabled' });
      await page.keyboard.press('Escape');
      await detail.waitFor({ state: 'hidden' });
    }
    console.log('Observed 2 proposal recaps and opened 2 exact read-only cards.');
  } catch (error) {
    await page.screenshot({ path: join(run, 'evidence/proposals-browser-failure.png') });
    throw error;
  }
} finally {
  await browser.close();
}
