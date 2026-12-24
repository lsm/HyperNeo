import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
const [port, fakeOrigin, run, phase] = process.argv.slice(2);
const desktop = process.argv.includes('--desktop');
assert(port && port !== '8399');
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER, timeout: 20000 });
const observations = [];
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 }, locale: 'en-US' });
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    assert(url.hostname === '127.0.0.1' && url.port !== '8399', `external browser request refused: ${url.origin}`);
    return route.continue();
  });
  const page = await context.newPage();
  if (desktop) {
    await page.addInitScript(() => {
      window.externalConsent = null;
      window.__TAURI_INTERNALS__ = {
        invoke: async (command, { path }) => {
          if (command === 'plugin:shell|open') window.externalConsent = path;
        },
      };
    });
  }
  page.on('websocket', (socket) => assert.equal(new URL(socket.url()).port, port));
  page.setDefaultTimeout(10000);
  const open = () => page.goto(`http://127.0.0.1:${port}/settings?tab=accounts`);
  const shot = async (name) => {
    await page.screenshot({ path: `${run}/evidence/google-settings-${phase}-${name}.png`, fullPage: true, animations: 'disabled' });
    const text = await page.locator('main').count() ? await page.locator('main').innerText() : await page.locator('body').innerText();
    for (const secret of ['synthetic-secret', 'synthetic-access', 'synthetic-refresh']) assert(!text.includes(secret));
    observations.push({ name, text });
  };
  const consent = async (begin, recoverRead = false) => {
    const popupEvent = desktop ? null : page.waitForEvent('popup');
    if (desktop) await page.evaluate(() => { window.externalConsent = null; });
    await begin();
    const popup = desktop ? await context.newPage() : await popupEvent;
    if (desktop) {
      const path = await (await page.waitForFunction(() => window.externalConsent)).jsonValue();
      assert.equal(new URL(path).origin, fakeOrigin);
      assert.equal(new URL(page.url()).pathname, '/settings');
      assert.equal(context.pages().length, 2, 'desktop does not open a popup');
      await popup.goto(path);
    }
    await popup.getByRole('heading', { name: 'Fake Google consent' }).waitFor();
    await page.getByRole('status').waitFor();
    if (recoverRead) {
      await fetch(`http://127.0.0.1:${port}/__fixture/read-fault?on=1`, { method: 'POST' });
      await page.getByRole('alert').filter({ hasText: 'Synthetic transient read outage' }).waitFor();
      await shot('read-error');
      await fetch(`http://127.0.0.1:${port}/__fixture/read-fault?on=0`, { method: 'POST' });
      await page.getByRole('alert').waitFor({ state: 'hidden' });
      await shot('read-recovered');
    }
    await shot('pending');
    await popup.getByRole('link', { name: 'Approve synthetic account' }).click();
    await popup.getByText('Authorization received. Return to the app to finish connecting.').waitFor();
    await popup.close();
  };
  await open();
  await page.getByRole('button', { name: 'Connect Google', exact: true }).waitFor();
  if (phase === 'initial') {
    await page.getByText('No accounts connected.', { exact: true }).waitFor();
    await shot('empty');
    await page.getByRole('button', { name: 'Connect Google', exact: true }).click();
    await page.getByLabel('Desktop client ID', { exact: true }).fill('synthetic-client');
    await page.getByLabel('Client secret (optional)', { exact: true }).fill('synthetic-secret');
    await consent(() => page.getByRole('button', { name: 'Continue to Google', exact: true }).click(), true);
    await page.getByText('one@example.test', { exact: true }).waitFor();
    await page.getByText('Connected', { exact: true }).waitFor();
    await page.getByText('Read Gmail', { exact: true }).waitFor();
    await page.getByText('Read calendar events', { exact: true }).waitFor();
    await shot('connected');
    await fetch(`${fakeOrigin}/fixture`, { method: 'POST', body: JSON.stringify({ subject: 'synthetic-other' }) });
    await consent(() => page.getByRole('button', { name: 'Reconnect', exact: true }).click());
    await page.getByRole('alert').filter({ hasText: 'Sign in with the same Google account to reconnect.' }).waitFor();
    assert.equal(await page.getByText('other@example.test', { exact: true }).count(), 0);
    await shot('mismatch');
    await fetch(`${fakeOrigin}/fixture`, { method: 'POST', body: JSON.stringify({ subject: 'synthetic-one' }) });
    await consent(() => page.getByRole('button', { name: 'Reconnect', exact: true }).click());
    await page.getByRole('status').waitFor({ state: 'hidden' });
    assert.equal(await page.getByRole('alert').count(), 0);
    await page.setViewportSize({ width: 390, height: 900 });
    await shot('mobile');
    const row = page.getByText('one@example.test', { exact: true });
    const bounds = await row.boundingBox(); assert(bounds.x >= 0 && bounds.x + bounds.width <= 391);
    assert(bounds.height <= 28, 'a short email must fit one line on the mobile account card');
  } else {
    await page.getByText('one@example.test', { exact: true }).waitFor();
    await page.getByText('Connected', { exact: true }).waitFor();
    await shot('restart');
    await consent(() => page.getByRole('button', { name: 'Reconnect', exact: true }).click());
    await page.getByRole('status').waitFor({ state: 'hidden' });
    await fetch(`${fakeOrigin}/fixture`, { method: 'POST', body: JSON.stringify({ subject: 'synthetic-other' }) });
    await consent(() => page.getByRole('button', { name: 'Connect Google', exact: true }).click());
    await page.getByText('other@example.test', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('Desktop client ID', { exact: true }).count(), 0);
    assert.equal(await page.getByText('Connected', { exact: true }).count(), 2);
    await shot('second-account');
    const one = page.locator('.st-trow', { hasText: 'one@example.test' });
    await one.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await page.getByText('Disconnected', { exact: true }).waitFor();
    await page.reload();
    await page.getByText('one@example.test', { exact: true }).waitFor();
    await page.getByText('Disconnected', { exact: true }).waitFor();
    await shot('disconnected');
    await one.getByRole('button', { name: 'Reconnect', exact: true }).click();
    await page.getByLabel('Desktop client ID', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(await page.getByLabel('Desktop client ID', { exact: true }).count(), 0);
  }
  await context.close();
} catch (error) {
  const failures = [];
  for (const context of browser.contexts()) for (const page of context.pages()) {
    const text = await page.locator('body').innerText().catch(() => 'page closed');
    failures.push({ url: page.url(), text });
    await page.screenshot({ path: `${run}/evidence/google-settings-${phase}-failure.png`, fullPage: true }).catch(() => {});
  }
  writeFileSync(`${run}/evidence/google-settings-${phase}-failure.json`, JSON.stringify(failures, null, 2));
  throw error;
} finally { await browser.close(); }
writeFileSync(`${run}/evidence/google-settings-${phase}.json`, JSON.stringify({ observations, desktopBridgeFixture: desktop, browserClosed: true }, null, 2));
