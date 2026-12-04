import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const [phase, run, port, daemonPort, ...ids] = process.argv.slice(2);
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER });
const evidence = {};
try {
  const pairing = await browser.newContext();
  const base = `http://127.0.0.1:${daemonPort}`;
  const paired = await pairing.request.post(`${base}/pair`, {
    headers: { origin: base },
    data: { code: process.env.PAIR_CODE, name: 'Synthetic answered-card browser' },
  });
  assert.equal(paired.status(), 200);
  const storageState = await pairing.storageState();
  await pairing.close();
  for (const locale of phase === 'timeline' ? ['en', 'zh-CN'] : ['en']) {
    const page = await browser.newPage({ storageState, locale, viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(10000);
    await page.route('**/*', (route) =>
      new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort()
    );
    await page.goto(`http://127.0.0.1:${port}/neo`);
    const rows = page.locator('[data-answered-card]');
    const visibleIds = () => rows.evaluateAll((nodes) => nodes.map((node) => node.dataset.answeredCard));
    if (phase === 'timeline') {
      const isEnglish = locale === 'en';
      const b = page.getByRole('button', {
        name: isEnglish ? 'Asked: Proceed with the child? · You chose: Confirm' : '问：Proceed with the child? · 你选了：确定',
      });
      await b.waitFor();
      assert.deepEqual(await visibleIds(), ['A', 'B', 'C']);
      const between = await page.getByText('Between the button answers.', { exact: true }).elementHandle();
      assert(between);
      const aBefore = await rows.first().evaluate((a, message) => !!(a.compareDocumentPosition(message) & Node.DOCUMENT_POSITION_FOLLOWING), between);
      const bAfter = await b.evaluate((b, message) => !!(b.compareDocumentPosition(message) & Node.DOCUMENT_POSITION_PRECEDING), between);
      assert(aBefore && bAfter);
      assert.equal(await b.evaluate((button) => getComputedStyle(button).backgroundColor), 'rgba(0, 0, 0, 0)');
      assert(await b.evaluate((button) => button.classList.contains('text-fg-faint')));
      const publication = page.locator(`[data-message-ref="${ids[0]}"]`);
      await publication.waitFor({ state: 'attached' });
      assert.equal(await publication.count(), 1);
      assert.equal((await publication.innerText()).trim(), '');
      assert.equal(await page.locator('[data-chat-question="worker-card"]').count(), 1);
      assert.equal(await page.locator('[data-chat-question="foreign-open"]').count(), 0);
      const fileLocale = isEnglish ? 'en' : 'zh-Hans';
      await page.screenshot({ path: `${run}/evidence/answered-timeline-${fileLocale}.png`, animations: 'disabled' });
      await b.click();
      const work = page.locator('[role="dialog"] #neo-ref-question-B');
      await work.getByText('Proceed with the child?', { exact: true }).waitFor();
      await page.screenshot({ path: `${run}/evidence/answered-work-${fileLocale}.png`, animations: 'disabled' });
      await page.reload();
      await b.waitFor();
      evidence[fileLocale] = { ids: await visibleIds(), lines: await rows.allInnerTexts(), aBefore, bAfter };
      assert.deepEqual(evidence[fileLocale].ids, ['A', 'B', 'C']);
    } else {
      await rows.last().waitFor();
      assert.deepEqual(await visibleIds(), ids.slice(14));
      const earlier = page.getByRole('button', { name: 'Load earlier saved conversation' });
      await earlier.click();
      await page.locator('[data-answered-card="recent-01"]').waitFor();
      assert.deepEqual(await visibleIds(), ids);
      await page.reload();
      await rows.last().waitFor();
      assert.deepEqual(await visibleIds(), ids.slice(14));
      await earlier.click();
      await page.locator('[data-answered-card="recent-01"]').waitFor();
      assert.deepEqual(await visibleIds(), ids);
      evidence.recentIds = await visibleIds();
    }
    await page.close();
  }
} finally {
  await browser.close();
  writeFileSync(`${run}/evidence/answered-web-${phase}.json`, JSON.stringify(evidence, null, 2));
}
console.log(`Browser ${phase} passed.`);
