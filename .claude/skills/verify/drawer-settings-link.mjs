import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const [port, , shots] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER || undefined });
try {
  const owner = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const pairing = await owner.newPage();
  await pairing.goto(`${base}/pair#${process.env.PAIR_CODE}`);
  await pairing.getByLabel('Name for this browser').fill('Drawer proof');
  await pairing.getByRole('button', { name: 'Pair this browser' }).click();
  await pairing.getByText('This browser is paired.').waitFor();
  const storageState = await owner.storageState();
  const failures = [];
  for (const [name, viewport, desktop] of [
    ['web', { width: 1280, height: 800 }, false],
    ['desktop', { width: 1200, height: 800 }, true],
    ['phone', { width: 390, height: 844 }, false],
  ]) {
    const context = await browser.newContext({ viewport, storageState, reducedMotion: 'reduce' });
    if (desktop)
      await context.addInitScript(() => {
        window.__TAURI_INTERNALS__ = { invoke: () => new Promise(() => {}) };
      });
    const page = await context.newPage();
    const composer = page.getByRole('textbox', { name: 'Message Neo', exact: true });
    const openDrawer = async () => {
      await page.goto(`${base}/`);
      await composer.waitFor();
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await page.locator('.neo-drawer').waitFor();
    };
    await page.goto(`${base}/settings?tab=devices`);
    await page.getByText('Remote access', { exact: true }).waitFor();
    await page.screenshot({ path: `${shots}/${name}-devices.png`, animations: 'disabled' });
    await openDrawer();
    await page.screenshot({ path: `${shots}/${name}-drawer.png`, animations: 'disabled' });
    try {
      await page.getByRole('link', { name: 'Devices & all settings' }).click({ timeout: 5000 });
      await page.waitForURL(`${base}/settings?tab=devices`);
      await page.getByText('Remote access', { exact: true }).waitFor();
      await page.getByRole('link', { name: 'Back to Neo' }).click({ timeout: 5000 });
      await composer.waitFor();
      assert.equal(new URL(page.url()).pathname, '/');
      assert.equal(context.pages().length, 1);
      console.log(`PASS ${name}: drawer -> Devices / Remote access -> Neo`);
    } catch (error) {
      failures.push(`${name}: ${error.message.split('\n')[0]}`);
    }
    await context.close();
  }
  assert.deepEqual(failures, []);
} finally {
  await browser.close();
}
