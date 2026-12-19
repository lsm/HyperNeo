import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const [port, run, label = 'after'] = process.argv.slice(2);
assert(port && run && port !== '8399', 'pass isolated port, run directory and before|after');
const base = `http://127.0.0.1:${port}`;
const env = { ...process.env, HOME: run + '/home', PATH: run + '/bin:' + process.env.PATH, NODE_ENV: 'test', VERIFY_PORT: port, HYPERNEO_DATA_DIR: `${run}/data` };
const rpc = (name, input = {}) => {
  const { reply } = JSON.parse(execFileSync('bun', ['.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], { encoding: 'utf8', env }));
  return reply.value ?? reply;
};
const { sessionId } = rpc('neo.open');
const pair = rpc('device.pair.create', { kind: 'human' });
execFileSync('bun', ['.claude/skills/verify/plan-signoff-review-seed.ts', run, sessionId], { env, stdio: 'inherit' });
const { questionId } = JSON.parse(readFileSync(`${run}/evidence/plan-signoff-review-card.json`, 'utf8'));
const expected = {
  en: ['Sign to merge the design', 'Review bot review-bot approved this commit (claude-code, glm-5.3); no cross-model review on this commit; required checks pass (12).'],
  'zh-Hans': ['签字后合并设计', '评审机器人 review-bot 批准了这个提交 (claude-code, glm-5.3)；这个提交没有跨模型评审；必需检查已通过（12 项）。'],
};
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}) });
const texts = {};
try {
  const pairing = await browser.newContext();
  const paired = await pairing.request.post(`${base}/pair`, { headers: { origin: base }, data: { code: pair.code, name: 'Synthetic design sign-off browser' } });
  assert.equal(paired.status(), 200);
  const storageState = await pairing.storageState();
  await pairing.close();
  for (const [language, [lead, review]] of Object.entries(expected)) {
    rpc('rpc:settings.global.update', { updates: { language } });
    for (const width of [1280, 390]) {
      const page = await browser.newPage({ storageState, viewport: { width, height: 900 }, hasTouch: width === 390, locale: 'en-US' });
      await page.goto(`${base}/neo`);
      if (width === 390) await page.getByRole('button', { name: language === 'en' ? /^Your work/ : /^你的事/ }).click();
      const card = page.locator('[data-human-queue]').locator(`[data-ask-question="${questionId}"]`);
      await card.getByText(lead, { exact: false }).first().waitFor();
      const text = await card.innerText();
      texts[`${language}-${width}`] = text;
      assert.equal(text.includes(review), label === 'after', `${language}-${width}: review line ${label === 'after' ? 'missing' : 'present'}`);
      await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity));
      await card.screenshot({ path: `${run}/evidence/plan-signoff-${label}-${language}-${width}.png` });
      await page.close();
    }
  }
  console.log(`PASS (${label}): the design sign-off card ${label === 'after' ? 'shows' : 'lacks'} the review line in English and Chinese at desktop and phone widths.`);
} finally {
  writeFileSync(`${run}/evidence/plan-signoff-${label}-texts.json`, JSON.stringify(texts, null, 2));
  rpc('rpc:settings.global.update', { updates: { language: 'en' } });
  await browser.close();
}
