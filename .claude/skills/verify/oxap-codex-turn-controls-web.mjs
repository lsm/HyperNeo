import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const [port, sessionId, run] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const credential = readFileSync(0, 'utf8');
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'], executablePath: process.env.VERIFY_BROWSER });

try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === base ? route.continue() : route.abort()
  );
  await context.addCookies([{ name: 'hyperneo_device', value: credential, url: base }]);
  const page = await context.newPage();
  const screenshot = (name) =>
    page.screenshot({ path: join(run, 'evidence', `${name}.png`), animations: 'disabled' });
  await page.goto(`${base}/session/${sessionId}`);
  await page.getByText('Ready', { exact: true }).waitFor();
  const composer = page.locator('textarea').first();
  const send = page.getByRole('button', { name: 'Send message', exact: true });
  const voiceCompact = async (action) => {
    await composer.fill('/compact');
    await composer.press('End');
    await page.getByRole('button', { name: 'Start voice input' }).click();
    const stop = page.getByRole('button', { name: `Stop, transcribe and ${action}` });
    await stop.waitFor();
    await page.waitForTimeout(700);
    await stop.click();
    const notice = page.getByText('Manual compaction is unavailable in OXAP Codex.', { exact: true });
    const refused = await notice.waitFor({ timeout: 5000 }).then(() => true, () => false);
    console.log('Voice', action, { refused, draft: await composer.inputValue() });
    await screenshot(`voice-${action}`);
    assert(refused);
    await page.waitForFunction(() => document.querySelector('textarea').value.includes('spoken instructions'), null, { timeout: 3000 });
    assert.match(await composer.inputValue(), /^\/compact\s+spoken instructions/);
    await notice.waitFor({ state: 'hidden' });
  };
  await voiceCompact('send');
  await composer.fill('Reply exactly TURN-CONTROLS-FIRST.');
  await send.click();
  await page.getByRole('button', { name: 'Stop generation' }).waitFor();
  await page.exposeFunction('sampling', () => existsSync(join(run, 'sampling')));
  await page.waitForFunction(() => window.sampling());
  await voiceCompact('queue');
  await composer.fill('Reply exactly TURN-CONTROLS-NEXT. Use no tools.');
  const queue = page.getByRole('button', { name: 'Queue for next turn' });
  await queue.waitFor();
  const steerButtons = await page.getByRole('button', { name: 'Steer current turn' }).count();
  await screenshot('active-composer');
  await queue.click();
  const remove = page.getByRole('button', { name: /Delete queued message:/ });
  await remove.waitFor();
  const promoteButtons = await page.getByRole('button', { name: /Move queued message to Steer/ }).count();
  await screenshot('queued-message');
  if (steerButtons === 0 && promoteButtons === 0) {
    await remove.click();
    await remove.waitFor({ state: 'hidden' });
    await composer.fill('Reply exactly TURN-CONTROLS-NEXT. Use no tools.');
    await queue.waitFor();
    await composer.press('Enter');
    await remove.waitFor();
    console.log('Enter placed the draft in the next-turn queue');
  }
  if (promoteButtons) await page.getByRole('button', { name: /Move queued message to Steer/ }).click();
  writeFileSync(join(run, 'release-response'), '');
  await page.getByText('TURN-CONTROLS-FIRST', { exact: true }).last().waitFor({ timeout: 30000 });
  await page.getByText('TURN-CONTROLS-NEXT', { exact: true }).last().waitFor({ timeout: 30000 });
  await composer.fill('/compact');
  await send.click();
  const unavailable = page.getByText('Manual compaction is unavailable in OXAP Codex.', { exact: true });
  const compactRefused = await unavailable.waitFor({ timeout: 5000 }).then(() => true, () => false);
  if (compactRefused) await unavailable.scrollIntoViewIfNeeded();
  await screenshot('manual-compact');
  const compactPreserved = (await composer.inputValue()) === '/compact';
  const observed = { steerButtons, promoteButtons, compactRefused, compactPreserved };
  console.log(JSON.stringify(observed));
  assert.deepEqual(observed, { steerButtons: 0, promoteButtons: 0, compactRefused: true, compactPreserved: true });
} finally {
  await browser.close();
}
