import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';

const [port, daemonPort, run] = process.argv.slice(2);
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
  const chat = page.locator('[aria-label="Public conversation"]');
  const replacement = chat.locator('[data-chat-question="replacement"]');
  const yes = replacement.getByRole('button', { name: 'Run the check', exact: true });
  const choice = chat.locator('[data-chat-question="choice"] [data-choice-option]', { hasText: 'Smoke test' });
  const overdue = chat.locator('[data-chat-question="overdue"] [data-choice-option]', { hasText: 'Let Neo handle it now' });
  const english = ['You chose: Run the check', 'You chose: Smoke test', 'You chose: Let Neo handle it now'];
  const chinese = ['你选了：Run the check', '你选了：Smoke test', '你选了：让 Neo 现在处理'];
  async function seeRecaps(recaps) {
    for (const recap of recaps)
      await page.locator('[data-card-reply-line]').getByText(recap, { exact: true }).waitFor();
  }
  try {
    await yes.waitFor();
    await choice.waitFor();
    await replacement.getByText('Check the revised draft?', { exact: true }).waitFor();
    await page.screenshot({ path: join(run, 'evidence/card-replies-open.png'), animations: 'disabled' });
    await yes.click();
    await choice.click();
    await overdue.click();
    await seeRecaps(english);
    await page.reload();
    await seeRecaps(english);
    await page.screenshot({ path: join(run, 'evidence/card-replies-answered.png'), animations: 'disabled' });
    execFileSync(
      'bun',
      ['.claude/skills/verify/rpc.ts', 'rpc:settings.global.update', JSON.stringify({ updates: { language: 'zh-Hans' } })],
      { env: { ...process.env, VERIFY_PORT: daemonPort } }
    );
    await page.reload();
    await seeRecaps(chinese);
    await page.screenshot({ path: join(run, 'evidence/card-replies-answered-zh-Hans.png'), animations: 'disabled' });
    await page.getByRole('button', { name: '搜索工作', exact: true }).click();
    await page.getByRole('searchbox').fill('cache ready');
    await page.getByRole('button', { name: /Is the cache ready/ }).click();
    const closed = page.getByRole('dialog').last();
    await closed.getByText(/Is the cache ready/).waitFor();
    await page.screenshot({ path: join(run, 'evidence/card-search-closed-zh-Hans.png'), animations: 'disabled' });
    const question = '你说的“Is the cache ready?”，Neo 一天了还没有跟进；可以让 Neo 现在处理';
    await page.locator('[data-card-reply-line]').getByText(question).waitFor({ timeout: 5000 });
    await closed.getByText(question, { exact: true }).waitFor({ timeout: 5000 });
    await closed.getByText('让 Neo 现在处理', { exact: true }).waitFor({ timeout: 5000 });
    await page.keyboard.press('Escape');
    await closed.waitFor({ state: 'detached' });
    await page.getByRole('searchbox').fill('revised draft');
    await page.getByRole('button', { name: /Check the revised draft/ }).click();
    await page.getByRole('dialog').last().getByText('Run the check', { exact: true }).waitFor({ timeout: 5000 });
  } catch (error) {
    await page.screenshot({ path: join(run, 'evidence/card-replies-failure.png') });
    throw error;
  }
} finally {
  await browser.close();
}
