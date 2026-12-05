import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';

const [port, daemonPort, run, language, phase] = process.argv.slice(2);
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
  const chat = page.locator(`[aria-label="${zh ? '公开对话' : 'Public conversation'}"]`);
  const records = chat.locator('button[data-chat-answer]');
  const screenshot = (name) =>
    page.screenshot({ path: `${evidence}/${name}-${language}.png`, animations: 'disabled' });
  const answerIds = () => records.evaluateAll((rows) => rows.map((row) => row.dataset.chatAnswer));
  const byId = (id) => records.and(page.locator(`[data-chat-answer="${id}"]`));
  const ready = async (id) => {
    await chat.waitFor();
    await byId(id).waitFor();
  };

  if (phase === 'answers') {
    const lineTexts = zh
      ? [
          '问：可以继续吗？\n你选了：确定',
          '问：继续子任务吗？\n你选了：确定',
          '问：目标要用什么？\n你选了：用这个示例。',
        ]
      : [
          'Asked: Proceed?\nYou chose: Confirm',
          'Asked: Proceed with the child?\nYou chose: Confirm',
          'Asked: What should the goal use?\nYou chose: Use the sample.',
        ];
    const between = zh ? '用示例来试试。' : 'Let’s try the sample.';
    const verifyTimeline = async () => {
      await ready('C');
      await chat.getByText(between, { exact: true }).waitFor();
      await chat.locator('[data-message-ref][id*="-publication-"]').waitFor({ state: 'attached' });
      assert.deepEqual(await answerIds(), ['A', 'B', 'C']);
      assert.deepEqual(await records.allInnerTexts(), lineTexts);
      const recaps = await chat.locator('button[data-chat-answer], [data-card-reply-line]').allInnerTexts();
      assert.equal(recaps.filter((text) => text === lineTexts[2]).length, 1);
      assert.equal(await chat.locator('[data-card-reply-line]').count(), 0);
      assert.match(await byId('A').getAttribute('class'), /\btext-fg-faint\b/);
      assert.equal(
        await byId('A').evaluate((node) => getComputedStyle(node).backgroundColor),
        'rgba(0, 0, 0, 0)'
      );
      const text = await chat.innerText();
      assert(text.indexOf(between) > text.indexOf(lineTexts[0]));
      assert(text.indexOf(between) < text.indexOf(lineTexts[1]));
      observed.timeline = text;
    };
    await verifyTimeline();
    await screenshot('timeline');
    await byId('B').click();
    const target = page.locator('#neo-ref-question-B');
    await target.waitFor();
    await page.waitForFunction(() => document.activeElement?.id === 'neo-ref-question-B');
    observed.work = await target.innerText();
    await screenshot('work');
    await page.mouse.move(0, 0);
    await page.reload();
    await verifyTimeline();
    await screenshot('reloaded');
  } else {
    const ids = Array.from(
      { length: 30 },
      (_, index) => `recent-${String(index + 1).padStart(2, '0')}`
    );
    const earlier = chat.getByRole('button', {
      name: zh ? '加载更早的对话' : 'Load earlier saved conversation',
    });
    for (let pass = 0; pass < 2; pass++) {
      await earlier.click({ trial: true });
      await chat.getByText('Message 55', { exact: true }).waitFor();
      await chat.getByText('Reply 55', { exact: true }).waitFor();
      await ready('recent-30');
      assert.deepEqual(await answerIds(), ids.slice(9), 'earliest loaded message filters answers');
      await earlier.click();
      await ready('recent-01');
      assert.deepEqual(
        await answerIds(),
        ids,
        'load earlier preserves the 30-answer limit and order'
      );
      await chat
        .locator('[data-card-reply-line]')
        .filter({ hasText: zh ? '你选了：用这个示例。' : 'You chose: Use the sample.' })
        .waitFor();
      observed.recentIds = await answerIds();
      if (pass === 0) await page.reload();
    }
  }
  console.log(`${language} ${phase}: ${phase === 'answers' ? 3 : 30} records verified`);
} catch (error) {
  await browser
    .contexts()
    .at(-1)
    ?.pages()
    .at(-1)
    ?.screenshot({ path: `${evidence}/failed-${phase}-${language}.png` });
  throw error;
} finally {
  await browser.close();
  writeFileSync(`${evidence}/${phase}-${language}.json`, JSON.stringify(observed, null, 2));
}
