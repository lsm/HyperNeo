import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';

const [port, daemonPort, run, language] = process.argv.slice(2);
const { chromium } = createRequire(import.meta.url)('playwright');
const zh = language === 'zh-Hans';
const browser = await chromium.launch({
  headless: true,
  ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
});
const evidence = `${run}/evidence`;
const observed = {};
try {
  const storageState = await pairMessageCopyBrowser(browser, {
    pairBase: `http://127.0.0.1:${daemonPort}`,
    pairCode: readFileSync(0, 'utf8'),
  });
  const page = await browser.newPage({ storageState, viewport: { width: 1280, height: 874 } });
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort()
  );
  await page.goto(`http://127.0.0.1:${port}/neo`);
  page.setDefaultTimeout(8000);
  const closeWork = page.getByRole('button', { name: zh ? '关闭工作列表' : 'Close work list' });
  const timeline = page.locator(`[aria-label="${zh ? '公开对话' : 'Public conversation'}"]`);
  const message = (text) => timeline.locator('article').filter({ has: page.getByText(text, { exact: true }) });
  const snapshot = async (target, name) => {
    await target.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${evidence}/${name}-${language}.png`, animations: 'disabled' });
    observed[name] = await target.innerText();
  };
  const follows = (before, after) => before.evaluate(
    (element, id) => !!(element.compareDocumentPosition(document.querySelector(id)) & Node.DOCUMENT_POSITION_FOLLOWING),
    after
  );
  const confirm = { name: zh ? '确定' : 'Confirm', exact: true };
  const release = message(zh ? '准备好后请确认发布。' : 'Please confirm when the plan is ready.');
  const human = message(zh ? '我已经检查过计划了。' : 'I’ve reviewed the plan.');
  await release.waitFor();
  await human.waitFor();
  assert(await follows(release, `[data-message-ref="${await human.getAttribute('data-message-ref')}"]`));
  await release.getByRole('button', confirm).waitFor({ timeout: 5000 });
  assert.equal(await release.getByRole('button', confirm).count(), 1, 'the release message owns its Confirm button');
  assert.equal(await timeline.locator(':scope > [data-chat-question="release"]').count(), 0);
  if (await closeWork.isVisible()) await closeWork.click();
  await snapshot(release, 'open');
  await release.getByRole('button', confirm).click();
  const answer = timeline.locator('[data-chat-answer="release"]');
  await answer.waitFor();
  assert(await follows(human, '[data-chat-answer="release"]'));
  assert.equal(await release.getByRole('button', confirm).count(), 0);
  assert.equal(await answer.innerText(), zh ? '问：发布这份计划吗？\n你选了：确定' : 'Asked: Publish this plan?\nYou chose: Confirm');
  await snapshot(answer, 'answered');

  const older = message(zh ? '请确认第一个场地。' : 'Please confirm the first venue.');
  const newer = message(zh ? '请确认备用场地。' : 'Please confirm the alternate venue.');
  const chip = older.getByRole('button', { name: zh ? /确认场地.*待回答/ : /Confirm the venue.*Open/ });
  await chip.waitFor();
  assert.equal(await older.getByRole('button', confirm).count(), 0);
  assert.equal(await newer.getByRole('button', confirm).count(), 1);
  await snapshot(chip, 'replacement');
  await chip.click();
  const work = page.locator('#neo-ref-question-venue');
  await work.waitFor();
  await page.waitForFunction(() => document.activeElement?.id === 'neo-ref-question-venue');
  await snapshot(work, 'work');
  await closeWork.click();
  await newer.getByRole('button', confirm).click();
  const venueAnswer = timeline.locator('[data-chat-answer="venue"]');
  await venueAnswer.waitFor();
  await chip.waitFor({ state: 'detached' });
  assert(await follows(human, '[data-chat-answer="venue"]'));

  const timing = message(zh ? '请确认这个时间。' : 'Please confirm the time.');
  const line = zh ? '问：确认这个时间吗？\n你选了：确定' : 'Asked: Confirm this time?\nYou chose: Confirm';
  const timingLine = timing.locator('[data-card-reply-line]');
  await timingLine.filter({ hasText: zh ? '你选了' : 'You chose' }).waitFor();
  assert.equal(await timingLine.innerText(), line);
  const recaps = await timeline.locator('[data-card-reply-line], [data-chat-answer]').allInnerTexts();
  assert.equal(recaps.filter((text) => text === line).length, 1);
  assert.equal(await timeline.locator('[data-chat-answer="timing"]').count(), 0);
  const quoting = message(zh ? '保留这条引用。' : 'Keep this quote.');
  const anchorId = (await quoting.locator('[data-reply-to]').getAttribute('data-reply-to')).slice('message:'.length);
  await quoting.locator('[data-reply-to] button').click();
  await timeline.locator(`[data-message-ref="${anchorId}"].neo-message-flash`).waitFor({ state: 'attached' });
  const withdrawn = message(zh ? '预订前请确认。' : 'Please confirm before booking.');
  const withdrawnLine = withdrawn.locator('[data-card-reply-line]');
  await withdrawnLine.filter({ hasText: zh ? '已收回' : 'Withdrawn' }).waitFor();
  assert.equal(await withdrawnLine.innerText(), zh ? '问：要预订茶点吗？\n已收回' : 'Asked: Book refreshments?\nWithdrawn');
  await snapshot(timing, 'result');
  await snapshot(withdrawn, 'withdrawn');
  console.log(`${language}: 2 button answers, 1 replacement with Work navigation, 1 aged-out answer with quote jump, 1 withdrawal.`);
} catch (error) {
  const page = browser.contexts().at(-1)?.pages().at(-1);
  observed.chat = await page?.locator('[aria-label="Public conversation"], [aria-label="公开对话"]').allTextContents();
  await page?.screenshot({ path: `${evidence}/failed-${language}.png` });
  throw error;
} finally {
  await browser.close();
  writeFileSync(`${evidence}/reference-${language}.json`, JSON.stringify(observed, null, 2));
}
