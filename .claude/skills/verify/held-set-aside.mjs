import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const [port, directory] = process.argv.slice(2);
assert(port && port !== '8399' && directory);
const evidence = join(resolve(directory), 'evidence');
const base = `http://127.0.0.1:${port}`;
const rpc = (name, input) => JSON.parse(execFileSync('bun', ['.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], { encoding: 'utf8' })).reply;
const pair = rpc('device.pair.create', { kind: 'human' });
const { chromium } = createRequire(import.meta.url)(process.env.VERIFY_PLAYWRIGHT || 'playwright');
const browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER });
const found = [];
try {
  const pairing = await browser.newContext();
  const response = await pairing.request.post(`${base}/pair`, { headers: { origin: base }, data: { code: pair.code, name: 'Synthetic Held browser' } });
  assert.equal(response.status(), 200);
  const storageState = await pairing.storageState();
  await pairing.close();
  const snapshot = rpc('neo.snapshot', {});
  assert.equal(snapshot.needsYou, 0);
  assert.equal(snapshot.humanQueue.items[0].step, 'held');
  for (const theme of ['light', 'dark']) {
    const context = await browser.newContext({ storageState, viewport: { width: 600, height: 900 }, colorScheme: theme });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(`${base}/neo`);
    const work = page.locator('button[aria-controls="neo-preview-work-panel"]');
    await work.waitFor();
    await page.waitForTimeout(1500);
    const badge = await work.locator('.neo-work-badge').allInnerTexts();
    const label = await work.getAttribute('aria-label');
    found.push({ theme, badge, label });
    await page.screenshot({ path: join(evidence, `held-set-aside-${theme}.png`), animations: 'disabled' });
    await work.click();
    const queue = page.locator('[data-human-queue]');
    await queue.getByRole('button', { name: 'On hold 1', exact: true }).click();
    await queue.getByRole('button', { name: 'Take back' }).click();
    await queue.getByRole('button', { name: 'Waiting on you 1', exact: true }).waitFor();
    await page.screenshot({ path: join(evidence, `held-set-aside-taken-back-${theme}.png`), animations: 'disabled' });
    rpc('neo.question.hold', { questionId: 'trip-card', held: true, requestId: crypto.randomUUID() });
    await context.close();
  }
} finally {
  writeFileSync(join(evidence, 'held-set-aside.json'), JSON.stringify(found, null, 2));
  await browser.close();
}
for (const { theme, badge, label } of found) {
  assert(badge.length === 1 && /1/.test(badge[0]) && /hold|aside/i.test(label ?? ''), `${theme}: the Work button must show the held card, saw badge ${JSON.stringify(badge)} label ${JSON.stringify(label)}`);
}
console.log('PASS: the Work button shows the held card and Take back returns it');
