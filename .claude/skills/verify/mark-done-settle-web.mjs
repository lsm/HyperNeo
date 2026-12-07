import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { revealAsk } from './queue-ask.mjs';

const [port, run, mode] = process.argv.slice(2);
assert.notEqual(port, '8399');
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}) });
const evidence = { mode, refusals: [], widths: [] };
let current;
try {
  const base = `http://127.0.0.1:${port}`;
  const pairing = await browser.newContext();
  const paired = await pairing.request.post(`${base}/pair`, {
    headers: { origin: base },
    data: { code: readFileSync(`${run}/pairing-code`, 'utf8'), name: 'Synthetic browser' },
  });
  assert.equal(paired.status(), 200);
  const storageState = await pairing.storageState();
  await pairing.close();
  const views = [['en', 'light', 1280]];
  if (mode === 'verify') views.push(
    ['en', 'dark', 1280],
    ['zh-Hans', 'light', 1280],
    ['zh-Hans', 'dark', 1280],
    ['en', 'light', 390],
  );
  for (const [locale, colorScheme, width] of views) {
    const page = await browser.newPage({ storageState, locale, colorScheme, viewport: { width, height: 900 } });
    current = page;
    page.setDefaultTimeout(15000);
    await page.goto(`${base}/neo`);
    assert.equal(await page.locator('html').getAttribute('data-theme'), colorScheme);
    if (width < 800) await page.getByRole('button', { name: /^Your work/ }).click();
    const card = (id) => revealAsk(page, id);
    const chinese = locale === 'zh-Hans';
    const actions = chinese ? '更多操作' : 'Matter actions';
    const markDone = chinese ? '标记做完' : 'Mark done';
    if (mode === 'verify') {
      const unfinished = await card('unfinished');
      const beforeState = await unfinished.getAttribute('data-ask-state');
      await unfinished.getByRole('button', { name: actions }).click();
      await page.getByRole('menuitem', { name: markDone }).click();
      const message = await unfinished.getByRole('alert').innerText();
      assert.equal(message, chinese
        ? '这个请求还有未完成的步骤：Review the draft、Send the report'
        : 'This request still has unfinished steps: Review the draft, Send the report');
      assert.equal(await unfinished.getAttribute('data-ask-state'), beforeState);
      await unfinished.getByRole('button', { name: actions }).click();
      await page.getByRole('menuitem', { name: markDone }).waitFor();
      await page.keyboard.press('Escape');
      await page.getByRole('menu').waitFor({ state: 'hidden' });
      const variant = `${locale}-${colorScheme}${width < 800 ? '-mobile' : ''}`;
      await unfinished.screenshot({ path: `${run}/evidence/unfinished-${variant}.png` });
      evidence.refusals.push({ locale, colorScheme, width, message });
      if (width === 1280 && colorScheme === 'light') {
        const legacy = await card('legacy-removed');
        await legacy.getByRole('button', { name: actions }).click();
        await page.getByRole('menuitem', { name: markDone }).click();
        const legacyMessage = await legacy.getByRole('alert').innerText();
        assert.equal(legacyMessage, chinese
          ? '这个请求还有未完成的步骤：Unfinished stage'
          : 'This request still has unfinished steps: Unfinished stage');
        await legacy.screenshot({ path: `${run}/evidence/legacy-removed-${locale}.png` });
        evidence.refusals.at(-1).legacyMessage = legacyMessage;
      }
      if (chinese || colorScheme === 'dark') {
        await page.close();
        continue;
      }
    }
    if (width === 1280) {
      await (await card('finish')).getByRole('button', { name: 'Matter actions' }).click();
      await page.getByRole('menuitem', { name: 'Mark done' }).click();
      if (mode === 'before') {
        await page.getByRole('alert').filter({ hasText: 'todos_unfinished' }).waitFor();
        assert.equal(await (await card('finish')).getByRole('alert').count(), 0);
        await page.screenshot({ path: `${run}/evidence/before.png` });
        evidence.refusedWithNoCardError = true;
        break;
      }
      await page.locator('[data-ask="finish"][data-ask-state="done"]:visible').waitFor();
      await (await card('finish')).getByRole('button', { name: 'Matter actions' }).click();
      await page.getByRole('menuitem', { name: 'Mark done' }).waitFor({ state: 'hidden' });
      evidence.settledActions = await page.getByRole('menuitem').allTextContents();
      assert.deepEqual(evidence.settledActions, ['Copy link', 'Reply']);
      await page.keyboard.press('Escape');
      await page.getByRole('menu').waitFor({ state: 'hidden' });
      await (await card('finish')).screenshot({ path: `${run}/evidence/marked-done.png` });
    }
    await (await card('stop-failure')).getByRole('button', { name: 'Matter actions' }).click();
    await page.getByRole('menuitem', { name: 'Mark done' }).click();
    const alert = (await card('stop-failure')).getByRole('alert');
    await alert.waitFor();
    assert.match(await alert.innerText(), /still open/);
    assert.equal(await alert.count(), 1);
    assert.equal(await (await card('finish')).getByRole('alert').count(), 0);
    await (await card('stop-failure')).screenshot({ path: `${run}/evidence/card-error-${width}.png` });
    await page.getByRole('menu').waitFor({ state: 'hidden' });
    await (await card('stop-failure')).getByRole('button', { name: 'Matter actions' }).click();
    await page.getByRole('menuitem', { name: 'Mark done' }).click();
    await alert.waitFor();
    evidence.widths.push({ width, cardError: await alert.innerText(), retry: true });
    await page.close();
  }
} catch (error) {
  if (current && !current.isClosed()) {
    writeFileSync(`${run}/evidence/failure.txt`, await current.locator('body').innerText());
    await current.screenshot({ path: `${run}/evidence/failure.png` });
  }
  throw error;
} finally {
  await browser.close();
  writeFileSync(`${run}/evidence/browser.json`, JSON.stringify(evidence, null, 2));
}
console.log(`Mark done: ${evidence.refusals.length} localized views, ${evidence.widths.length} stop-failure retry views`);
