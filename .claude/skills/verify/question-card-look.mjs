import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { revealAsk } from './queue-ask.mjs';

const [port, directory, out, label] = process.argv.slice(2);
assert(port && directory && out && label, 'usage: question-card-look.mjs <port> <run-dir> <out> <label>');
assert.notEqual(port, '8399');
const run = realpathSync(resolve(directory));
const log = readFileSync(`${run}/daemon.log`, 'utf8');
assert(log.includes('HyperNeo Test Server') && log.includes('/data/daemon.db'), log);
const opened = JSON.parse(execFileSync('bun', ['.claude/skills/verify/rpc.ts', 'neo.open', '{}'], {
  env: { ...process.env, VERIFY_PORT: port }, encoding: 'utf8',
})).reply;
assert(opened.ok);
const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;
const ask = crypto.randomUUID();
const question = crypto.randomUUID();
const text = [
  '**Which release window should we use?**', '',
  '- The beta build passed every check', '- Two testers are away this week', '',
  'Plan: `/Users/synthetic/HyperNeo/release/plan.md`',
].join('\n');
const options = ['Ship Monday morning', 'Wait until Thursday', 'Hold for the next sprint'];
const now = Date.now() - 4 * 60_000;
execFileSync('sqlite3', [`${run}/data/daemon.db`, `
INSERT INTO neo_matters(id,session_id,title,request,status,created_at,updated_at) VALUES(${quote(ask)},${quote(opened.sessionId)},'Release the beta','Synthetic verification only','open',${now},${now});
INSERT INTO neo_questions(id,matter_id,text,kind,options,recommended,state,created_at) VALUES(${quote(question)},${quote(ask)},${quote(text)},'choice',${quote(JSON.stringify(options))},${quote(options[1])},'open',${now});`]);
const { chromium } = createRequire(import.meta.url)(process.env.VERIFY_PLAYWRIGHT ?? 'playwright');
const browser = await chromium.launch({ headless: true, ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}) });
const base = `http://127.0.0.1:${port}`;
const code = JSON.parse(execFileSync('bun', ['.claude/skills/verify/rpc.ts', 'device.pair.create', JSON.stringify({ kind: 'human', name: 'Question card browser' })], {
  env: { ...process.env, VERIFY_PORT: port }, encoding: 'utf8',
})).reply.code;
assert(code, 'no pairing code');
try {
  const pairing = await browser.newContext();
  const pairPage = await pairing.newPage();
  await pairPage.goto(`${base}/pair#${code}`);
  await pairPage.getByRole('button', { name: 'Pair this browser' }).click();
  await pairPage.getByText('This browser is paired.').waitFor({ timeout: 10000 });
  const storageState = await pairing.storageState();
  await pairing.close();
  for (const width of [390, 1280])
    for (const colorScheme of ['light', 'dark']) {
      const context = await browser.newContext({ viewport: { width, height: 1000 }, colorScheme, deviceScaleFactor: 2, storageState });
      const page = await context.newPage();
      await page.goto(`${base}/neo`);
      if (width === 390) await page.getByRole('button', { name: /^Your work/ }).click();
      const card = await revealAsk(page, ask);
      const box = card.locator(`[data-ask-question="${question}"]`);
      await box.waitFor();
      assert.equal(await box.locator('[data-choice-option]').count(), 3);
      assert(await box.getByRole('button', { name: /Wait until Thursday/ }).isEnabled());
      await page.evaluate(() => document.fonts.ready);
      await page.waitForFunction(() => !document.getAnimations().some((animation) => animation.playState === 'running'));
      const path = `${out}/${label}-${width}-${colorScheme}.png`;
      await card.screenshot({ path, animations: 'disabled' });
      console.log(path);
      await context.close();
    }
} finally {
  await browser.close();
}
