import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const [port, requestId, run, replyId, caption] = process.argv.slice(2);
assert(!['8399', '8499'].includes(port));
const base = `http://127.0.0.1:${port}`;
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({
  headless: true,
  ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
});
try {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 390, height: 844 } });
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    return url.origin === base || url.protocol === 'blob:' ? route.continue() : route.abort();
  });
  const paired = await context.request.post(`${base}/pair`, {
    headers: { Origin: base },
    data: { name: 'Synthetic playback browser', code: process.env.PAIR_CODE },
  });
  assert.equal(paired.status(), 200);
  const page = await context.newPage();
  await page.goto(`${base}/neo`);
  const reply = page.locator(`[data-message-ref="${replyId}"]`);
  await reply.getByText(caption, { exact: true }).waitFor();
  assert(!(await reply.textContent()).includes('Attachment ID:'));
  const ask = page.locator(`[data-message-ref="${requestId}"]`);
  await ask.getByRole('button', { name: 'Retry', exact: true }).waitFor();
  assert.equal(await ask.getByRole('button', { name: 'Edit and send again' }).count(), 0);
  await ask.getByRole('button', { name: /clip\.mp4/ }).first().click();
  const video = page.locator('video');
  await video.waitFor();
  assert(await video.evaluate((player) => player.controls));
  await video.evaluate((player) => player.play());
  await page.waitForFunction(() => document.querySelector('video')?.currentTime >= 1);
  await page.screenshot({ path: join(run, 'evidence/attachment-video-playing.png') });
  console.log('PASS recorded chat upload opens and plays in the existing video player');
} finally {
  await browser.close();
}
