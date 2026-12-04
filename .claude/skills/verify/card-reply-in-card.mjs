import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';

const [port, run, pairBase, pairCode] = process.argv.slice(2);
assert.notEqual(port, '8399');
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({
  headless: true,
  ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
});
const storageState = await pairMessageCopyBrowser(browser, { pairBase, pairCode });
const evidence = [];
const chat = (page) => page.locator('[aria-label="公开对话"]');
async function open(width) {
  const context = await browser.newContext({
    viewport: { width, height: 874 },
    locale: 'zh-CN',
    storageState,
  });
  const page = await context.newPage();
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort()
  );
  await page.goto(`http://127.0.0.1:${port}/neo`);
  try {
    await chat(page).waitFor();
  } catch (cause) {
    await page.screenshot({ path: `${run}/evidence/failed-${width}.png` });
    throw cause;
  }
  return page;
}
async function openCard(page, width) {
  const row = page.locator('[data-chat-question]');
  await row.waitFor();
  await row.locator('[data-quote-bar]', { hasText: '回复：发布前要不要先跑一遍冒烟？' }).waitFor();
  const text = await chat(page).innerText();
  assert(!text.includes('我给你回了'), 'no separate notice bubble');
  assert.equal(await page.locator('[data-card-reply-line]').count(), 0);
  assert.equal(await row.count(), 1, 'the question shows once');
  await page.screenshot({ path: `${run}/evidence/open-${width}.png`, animations: 'disabled' });
  evidence.push({ width, state: 'open', chat: text });
  return row;
}
async function closedLine(page, width, name) {
  const line = page.locator('[data-chat-answer]');
  await line.filter({ hasText: '你选了' }).waitFor();
  const text = await line.innerText();
  assert.equal(text, '问：要先跑冒烟再发吗？ · 你选了：1 (先跑)');
  assert.equal(await page.locator('[data-chat-question]').count(), 0);
  assert.equal(await page.locator('[data-card-reply-line]').count(), 0);
  assert(!(await chat(page).innerText()).includes('我给你回了'));
  await page.screenshot({ path: `${run}/evidence/${name}-${width}.png`, animations: 'disabled' });
  evidence.push({ width, state: name, line: text });
}
try {
  const phone = await open(402);
  await openCard(phone, 402);
  await phone.close();
  const desk = await open(1280);
  const row = await openCard(desk, 1280);
  await row.locator('[data-choice-option]', { hasText: '先跑' }).click();
  await closedLine(desk, 1280, 'closed');
  await desk.reload();
  await chat(desk).waitFor();
  await closedLine(desk, 1280, 'reloaded');
  await desk.close();
  const later = await open(402);
  await closedLine(later, 402, 'closed');
  await later.close();
} finally {
  await browser.close();
  writeFileSync(`${run}/evidence/browser.json`, JSON.stringify(evidence, null, 2));
}
