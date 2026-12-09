import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';

const [port, run, evidence, pairJson] = process.argv.slice(2);
assert(Number(port) > 0 && Number(port) !== 8399 && run && evidence);
const base = `http://127.0.0.1:${port}`;
const { sessionId } = JSON.parse(await readFile(`${run}/evidence/session.json`, 'utf8')).reply;
const { code } = JSON.parse(pairJson).reply;
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({
  headless: true,
  ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
});
const observed = { sessionId };
try {
  const storageState = await pairMessageCopyBrowser(browser, { pairBase: base, pairCode: code });
  const context = await browser.newContext({ storageState, viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  await page.goto(`${base}/session/${sessionId}`);
  const composer = page.getByPlaceholder('Ask or make anything...');
  const transcript = page.locator('[data-messages-container]');
  const sent = 'Connected send admission check';
  await composer.fill(sent);
  await composer.press('Enter');
  await transcript.getByText(sent, { exact: true }).waitFor();
  observed.connectedSendVisible = true;

  execFileSync('.claude/skills/verify/stop.sh', [run], { stdio: 'inherit' });
  await page.waitForFunction(() => document.querySelector('textarea')?.disabled === true);
  observed.composerDisabledWhileDown = true;
  await page.screenshot({ path: `${evidence}/daemon-down.png` });
  execFileSync('.claude/skills/verify/launch.sh', [port, run], { stdio: 'inherit' });
  await page.waitForFunction(() => document.querySelector('textarea')?.disabled === false, null, { timeout: 30000 });
  const queued = 'Send after reconnect admission check';
  await composer.fill(queued);
  await composer.press('Enter');
  await transcript.getByText(queued, { exact: true }).waitFor();
  observed.sendAfterReconnectVisible = true;

  await page.reload();
  for (const text of [sent, queued]) {
    await transcript.getByText(text, { exact: true }).first().waitFor();
    observed[`${text} count after reload`] = await transcript.getByText(text, { exact: true }).count();
    assert.equal(observed[`${text} count after reload`], 1, `${text} must be stored once`);
  }
  await page.screenshot({ path: `${evidence}/after-reload.png` });
} finally {
  await writeFile(`${evidence}/observed.json`, JSON.stringify(observed, null, 2));
  await browser.close();
}
console.log('PASS chat send admission', JSON.stringify(observed));
