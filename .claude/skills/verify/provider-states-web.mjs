import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const [port, pairCode, run, fixturesJson] = process.argv.slice(2);
assert(port && pairCode && run && fixturesJson && port !== '8399');
const fixtures = JSON.parse(fixturesJson);
const base = `http://127.0.0.1:${port}`;
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({
  headless: true,
  ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
  timeout: 20000,
});
const observations = [];
try {
  const pairing = await browser.newContext();
  const paired = await pairing.request.post(`${base}/pair`, {
    headers: { origin: base },
    data: { code: pairCode, name: 'Synthetic provider states browser' },
  });
  assert.equal(paired.status(), 200);
  const storageState = await pairing.storageState();
  await pairing.close();
  const context = await browser.newContext({
    viewport: { width: 1280, height: 1000 },
    locale: 'en-US',
    storageState,
  });
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    assert(
      ['127.0.0.1', 'localhost'].includes(url.hostname) && url.port !== '8399',
      `external request refused: ${url.origin}`
    );
    return route.continue();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto(`${base}/settings?tab=providers`);
    await page.getByRole('heading', { name: 'Model providers', exact: true }).waitFor();
    for (const { displayName, status } of fixtures) {
      const button = page.getByRole('button', { name: displayName, exact: true });
      await button.waitFor();
      assert.equal(await button.getAttribute('title'), status, `${displayName} status at ${width}px`);
      const row = button.locator('xpath=ancestor::div[contains(@class,"st-trow")]');
      assert(
        (await row.innerText()).includes(status),
        `${displayName} row shows ${status} at ${width}px`
      );
    }
    assert(!(await page.locator('body').innerText()).includes('sk-proof-secret'));
    assert.deepEqual(errors, []);
    await page.screenshot({
      path: `${run}/evidence/provider-states-${width}.png`,
      fullPage: true,
      animations: 'disabled',
    });
    observations.push({ width, rows: fixtures.length, statusesMatch: true });
  }
  writeFileSync(
    `${run}/evidence/provider-states-web.json`,
    JSON.stringify({ passed: true, observations }, null, 2)
  );
  console.log('PASS: full settings shows the daemon state with today’s wording at 1280 and 390 px');
} finally {
  await browser.close();
}
