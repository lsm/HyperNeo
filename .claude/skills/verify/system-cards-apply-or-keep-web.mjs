import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const [port, directory] = process.argv.slice(2);
assert(port && directory, 'usage: system-cards-apply-or-keep-web.mjs <port> <run-dir>');
assert.notEqual(port, '8399');
const run = resolve(directory);
const log = readFileSync(`${run}/daemon.log`, 'utf8');
assert(log.includes('HyperNeo Test Server') && log.includes(`Database: ${run}/data/daemon.db`));
const rpc = (name, input = {}) => {
  const reply = JSON.parse(execFileSync('bun', ['.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: port }, encoding: 'utf8',
  })).reply;
  assert(!reply.error, JSON.stringify(reply));
  return reply.value ?? reply;
};
rpc('neo.open');
const setting = { pack: 'coding', scope: { kind: 'repo', key: 'synthetic/web' }, key: 'mergePolicy' };
const { questionId } = rpc('pack.preferences.ask', { requestId: 'web', values: [{ ...setting, value: 'ci_only' }] });
const rules = ['Ask before sending.', 'Keep receipts.', 'Ask before booking.'];
rpc('neo.rule.save', { add: rules });
const { questionId: ruleId } = rpc('neo.rule.ask', {
  requestId: 'merge', remove: [rules[2], rules[0]], add: ['Ask before sending or booking.', rules[1], 'Ask before sending or booking.'],
});
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}) });
const result = {};
try {
  const code = rpc('device.pair.create', { kind: 'human', name: 'Synthetic settings browser' }).code;
  assert(code, 'no pairing code');
  const page = await browser.newPage({ viewport: { width: 390, height: 1000 } });
  await page.goto(`http://127.0.0.1:${port}/pair#${code}`);
  await page.getByRole('button', { name: 'Pair this browser' }).click();
  await page.getByText('This browser is paired.').waitFor({ timeout: 10000 });
  await page.goto(`http://127.0.0.1:${port}/neo`);
  await page.getByRole('button', { name: /^Your work/ }).click();
  const body = page.locator(`.neo-scene-sheet [data-human-queue] [data-ask-question="${questionId}"]`);
  await body.waitFor();
  const rule = page.locator(`[data-human-queue] [data-ask-question="${ruleId}"]`).filter({ visible: true });
  result.rule = await rule.innerText({ timeout: 5000 });
  assert.match(result.rule, /− #1 Ask before sending\.\s+− #3 Ask before booking\.\s+→ Ask before sending or booking\./);
  assert.doesNotMatch(result.rule, /Keep receipts\./);
  assert.equal(result.rule.split('→').length - 1, 1);
  await rule.getByRole('button', { name: 'Reply in chat' }).click();
  await page.locator('[data-quote-bar]').waitFor({ timeout: 5000 });
  assert.equal(rpc('neo.question.get', { questionId: ruleId }).question.state, 'open');
  await page.getByRole('button', { name: /^Your work/ }).click();
  result.options = await body.locator('[data-choice-option]').allTextContents();
  result.yesNoButtons = await body.getByRole('button', { name: /^(Yes|No)$/ }).count();
  await page.waitForFunction(() => Math.abs(document.querySelector('.neo-scene-sheet').getBoundingClientRect().x) < 0.1);
  await page.screenshot({ path: `${run}/evidence/system-cards-apply-or-keep-web.png`, fullPage: true });
  await body.getByRole('button', { name: /Apply these settings$/ }).click();
  await page.waitForFunction(() => true);
  for (let i = 0; i < 50 && !result.saved; i++) {
    result.saved = rpc('pack.preferences.get', setting).preference?.value ?? null;
    if (!result.saved) await new Promise((done) => setTimeout(done, 100));
  }
} finally {
  await browser.close();
  writeFileSync(`${run}/evidence/system-cards-apply-or-keep-web.json`, JSON.stringify(result, null, 2));
}
assert.deepEqual(result.options, ['1Apply these settings', '2Keep current settings']);
assert.equal(result.yesNoButtons, 0);
assert.equal(result.saved, 'ci_only');
console.log(`PASS: the web card shows Apply these settings and Keep current settings with no yes/no buttons, and tapping Apply saves the setting. ${run}/evidence/system-cards-apply-or-keep-web.json`);
