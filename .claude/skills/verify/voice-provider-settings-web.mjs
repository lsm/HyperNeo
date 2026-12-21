import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const [port, evidence] = process.argv.slice(2);
assert(port && port !== '8399' && evidence && process.env.PAIR_CODE);
const { chromium } = createRequire(import.meta.url)('playwright');
const base = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER });
try {
  const pairing = await browser.newContext();
  const response = await pairing.request.post(`${base}/pair`, {
    headers: { origin: base }, data: { code: process.env.PAIR_CODE, name: 'Synthetic browser' },
  });
  assert.equal(response.status(), 200);
  const storageState = await pairing.storageState();
  await pairing.close();
  for (const width of [1280, 390]) {
    for (const theme of ['light', 'dark']) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, storageState, colorScheme: theme });
      await context.addInitScript((value) => localStorage.setItem('theme', value), theme);
      const page = await context.newPage();
      await page.goto(`${base}/settings?tab=voice`);
      await page.getByLabel('Spoken replies service', { exact: true }).waitFor({ timeout: 30000 });
      assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
      assert.equal(await page.getByLabel('Live model', { exact: true }).count(), 0);
      assert(await page.getByLabel('Transcription endpoint', { exact: true }).evaluate((batch) => {
        const model = document.querySelector('[aria-label="Transcription model"]');
        const live = document.querySelector('[aria-label="Live transcription service"]');
        return model && live && (batch.compareDocumentPosition(model) & Node.DOCUMENT_POSITION_FOLLOWING) &&
          (model.compareDocumentPosition(live) & Node.DOCUMENT_POSITION_FOLLOWING);
      }));
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1));
      await page.screenshot({ path: `${evidence}/voice-provider-${theme}-${width}.png`, fullPage: true, animations: 'disabled' });
      await page.getByLabel('Spoken replies voice', { exact: true }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${evidence}/voice-speech-${theme}-${width}.png`, fullPage: true, animations: 'disabled' });
      await context.close();
    }
  }
  const context = await browser.newContext({ storageState });
  const page = await context.newPage();
  await page.goto(`${base}/settings?tab=voice`);
  await page.getByLabel('Spoken replies service', { exact: true }).waitFor({ timeout: 30000 });
  for (const [label, value] of [['Transcription service', 'deepgram'], ['Live transcription service', 'openai-realtime'], ['Spoken replies service', 'deepgram']]) {
    await page.getByLabel(label, { exact: true }).selectOption(value);
    await page.getByLabel(label, { exact: true }).waitFor({ state: 'visible' });
    await page.waitForFunction(([name, expected]) => {
      const e = document.querySelector(`[aria-label="${name}"]`);
      return e && !e.disabled && e.value === expected;
    }, [label, value]);
  }
  for (const [label, value] of [['Spoken replies endpoint', 'https://speech.example.test/v1/speak'], ['Spoken replies model', 'synthetic-model'], ['Spoken replies voice', 'synthetic-voice']]) {
    await page.getByLabel(label, { exact: true }).fill(value);
    await page.getByLabel(label, { exact: true }).blur();
    await page.waitForTimeout(200);
  }
  await page.reload();
  await page.getByLabel('Spoken replies service', { exact: true }).waitFor({ timeout: 30000 });
  for (const [label, value] of [['Transcription service', 'deepgram'], ['Live transcription service', 'openai-realtime'], ['Spoken replies service', 'deepgram'], ['Spoken replies endpoint', 'https://speech.example.test/v1/speak'], ['Spoken replies model', 'synthetic-model'], ['Spoken replies voice', 'synthetic-voice']]) {
    await page.waitForFunction(([name, expected]) => document.querySelector(`[aria-label="${name}"]`)?.value === expected, [label, value]);
  }
  await context.close();
  console.log(JSON.stringify({ screenshots: 8, providersPersist: true, speechFieldsPersist: true, liveModelAbsent: true }));
} finally {
  await browser.close();
}
