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
      await page.getByLabel('Read replies aloud: Service', { exact: true }).waitFor({ timeout: 30000 });
      assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
      assert.equal(await page.getByLabel('Transcribe while speaking: Model', { exact: true }).count(), 0);
      assert.equal(await page.getByRole('button', { name: 'Save', exact: true }).count(), 0);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1));
      await page.screenshot({ path: `${evidence}/voice-provider-${theme}-${width}.png`, fullPage: true, animations: 'disabled' });
      await page.getByLabel('Read replies aloud: Voice', { exact: true }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${evidence}/voice-speech-${theme}-${width}.png`, fullPage: true, animations: 'disabled' });
      await context.close();
    }
  }
  const context = await browser.newContext({ storageState });
  const page = await context.newPage();
  await page.goto(`${base}/settings?tab=voice`);
  await page.getByLabel('Read replies aloud: Service', { exact: true }).waitFor({ timeout: 30000 });
  const card = (name) => page.locator('.st-group').filter({ has: page.getByRole('switch', { name, exact: true }) });
  const aloud = card('Read replies aloud');
  await page.getByLabel('Read replies aloud: Service', { exact: true }).selectOption('custom');
  const address = page.getByLabel('Read replies aloud: Server address', { exact: true });
  await address.fill('https:/');
  await address.blur();
  assert(await aloud.getByRole('button', { name: 'Save', exact: true }).isDisabled());
  const values = [['Read replies aloud: Server address', 'https://speech.example.test'], ['Read replies aloud: Model', 'synthetic-model'], ['Read replies aloud: Voice', 'synthetic-voice']];
  for (const [label, value] of values) await page.getByLabel(label, { exact: true }).fill(value);
  await aloud.getByRole('button', { name: 'Save', exact: true }).click();
  await aloud.getByText('Saved.', { exact: true }).waitFor();
  await page.reload();
  await address.waitFor({ timeout: 30000 });
  for (const [label, value] of values) assert.equal(await page.getByLabel(label, { exact: true }).inputValue(), value);
  await page.getByRole('switch', { name: 'Read replies aloud', exact: true }).click();
  await address.waitFor({ state: 'detached' });
  await context.close();
  console.log(JSON.stringify({ screenshots: 8, wrongAddressBlocked: true, speechFieldsPersist: true, offHidesFields: true, liveModelAbsent: true }));
} finally {
  await browser.close();
}
