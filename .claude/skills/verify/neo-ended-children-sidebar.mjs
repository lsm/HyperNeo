import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const [port, state, out, phase] = process.argv.slice(2);
assert(port && port !== '8399');
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({
  headless: true,
  ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
});
try {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    ...(existsSync(state) ? { storageState: state } : {}),
  });
  const page = await context.newPage();
  if (phase === 'ended') {
    await page.goto(`http://127.0.0.1:${port}/pair#${process.env.PAIR_CODE}`);
    await page.getByLabel('Name for this browser').fill('Sidebar check');
    await page.getByRole('button', { name: 'Pair this browser' }).click();
    await page.getByText('This browser is paired.').waitFor();
    await context.storageState({ path: state });
  }
  await page.goto(`http://127.0.0.1:${port}/sessions`);
  await page.getByText('Goal: synthetic').first().waitFor();
  const children = ['Neo 2', 'Neo 3', 'Neo nightly review'];
  const disclosure = page.getByRole('button', { name: 'Show child conversations for Neo' });
  if (phase === 'ended') {
    await disclosure.first().click();
    for (const title of children) await page.getByText(title, { exact: true }).first().waitFor();
  } else {
    for (const title of children)
      assert.equal(await page.getByText(title, { exact: true }).count(), 0, `${title} is gone`);
    assert.equal(await disclosure.count(), 0, 'Neo has nothing left to unfold');
  }
  await page.screenshot({ path: join(out, `sidebar-${phase}.png`) });
  console.log(`PASS sidebar with children ${phase}`);
} finally {
  await browser.close();
}
