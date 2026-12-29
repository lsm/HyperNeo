import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const [port, run] = process.argv.slice(2);
assert(port && port !== '8399' && run);
assert(readFileSync(`${run}/daemon.log`, 'utf8').includes(`Database: ${run}/`));
const { worker } = JSON.parse(readFileSync(`${run}/evidence/steps-seed.json`, 'utf8'));
const { code } = JSON.parse(execFileSync('bun', ['.claude/skills/verify/rpc.ts', 'device.pair.create', '{"kind":"human"}'], {
  env: { ...process.env, VERIFY_PORT: port, HYPERNEO_DATA_DIR: `${run}/data` },
  encoding: 'utf8',
})).reply;
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER });
try {
  const base = `http://127.0.0.1:${port}`;
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'en-US' });
  assert.equal((await context.request.post(`${base}/pair`, {
    headers: { origin: base },
    data: { code, name: 'Compaction proof browser' },
  })).status(), 200);
  const page = await context.newPage();
  await page.goto(`${base}/session/${worker}`);
  const card = page.getByRole('button', { name: /Compact.*Manual/ });
  await card.waitFor();
  const text = await card.innerText();
  for (const expected of ['Before: 121,975 tokens', 'After: 23,509 tokens', 'Current context: 75,966 / 200,000']) {
    assert(text.includes(expected), text);
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await card.screenshot({ path: `${run}/evidence/compact-card-phone.png` });
  await card.click();
  await page.getByText('Metadata:', { exact: true }).waitFor();
  writeFileSync(`${run}/evidence/compact-card.json`, JSON.stringify({ text, viewport: 390 }, null, 2));
  console.log('PASS: the phone-width chat separates compact event counts from the current window.');
} finally {
  await browser.close();
}
