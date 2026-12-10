import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const [port, run] = process.argv.slice(2);
assert(port && run && port !== '8399', 'pass isolated port and run directory');
const { questionId } = JSON.parse(readFileSync(`${run}/evidence/neo-home-github-web.json`, 'utf8')).proposed;
const base = `http://127.0.0.1:${port}`;
const rpc = (name, input) => JSON.parse(execFileSync('bun', [
  '.claude/skills/verify/rpc.ts', name, JSON.stringify(input),
], { encoding: 'utf8', env: { ...process.env, VERIFY_PORT: port, HYPERNEO_DATA_DIR: `${run}/data` } })).reply;
const pair = rpc('device.pair.create', { kind: 'human' });
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}) });
const texts = {};
const expected = {
  en: ['Create private GitHub repository', 'Create private repo', 'Keep local'],
  'zh-Hans': ['要创建私有 GitHub 仓库', '创建私有仓库', '保留本地'],
};
try {
  const pairing = await browser.newContext();
  const paired = await pairing.request.post(`${base}/pair`, {
    headers: { origin: base }, data: { code: pair.code, name: 'Synthetic Home browser' },
  });
  assert.equal(paired.status(), 200);
  const storageState = await pairing.storageState();
  await pairing.close();
  for (const [language, [text, create, keep]] of Object.entries(expected)) {
    rpc('rpc:settings.global.update', { updates: { language } });
    for (const width of [1280, 390]) {
      const page = await browser.newPage({ storageState, viewport: { width, height: 1000 }, hasTouch: width === 390, locale: 'en-US' });
      await page.goto(`${base}/neo`);
      if (width === 390) await page.getByRole('button', { name: language === 'en' ? /^Your work/ : /^你的事/ }).click();
      const card = page.locator('[data-human-queue]').locator(`[data-ask-question="${questionId}"]`);
      await card.locator('p').filter({ hasText: text }).waitFor();
      texts[`${language}-${width}`] = await card.innerText();
      assert(texts[`${language}-${width}`].includes('fixture-owner/neo-home'));
      assert(await card.getByRole('button', { name: new RegExp(`${create}$`) }).isEnabled());
      const keepButton = card.getByRole('button', { name: new RegExp(`${keep}$`) });
      assert(await keepButton.isEnabled());
      await page.screenshot({ path: `${run}/evidence/home-github-${language}-${width}.png`, fullPage: true });
      if (language === 'zh-Hans') {
        assert(!texts[`${language}-${width}`].includes('Create private'));
        if (width === 390) {
          await keepButton.tap();
          await card.waitFor({ state: 'detached' });
        }
      }
      await page.close();
    }
  }
  const answered = rpc('neo.question.get', { questionId });
  const { question } = answered.value ?? answered;
  assert.equal([question.answer].flat()[0], 'Keep local');
  const snapshot = rpc('neo.snapshot', {});
  const record = (snapshot.value ?? snapshot).answeredCards?.find((card) => card.questionId === questionId);
  writeFileSync(`${run}/evidence/home-github-web-result.json`, JSON.stringify({ texts, answer: question.answer, record }, null, 2));
  assert.equal(record?.textCodes?.[0]?.code, 'question.homeRepository');
  assert.equal(record?.picked[0]?.code?.code, 'question.homeKeepLocal');
  assert(!readFileSync(`${run}/evidence/home-gh.log`, 'utf8').includes('repo create'));
  console.log('PASS: the private repository card reads and answers in both languages at desktop and phone widths, and keeps its answered record coded.');
} finally {
  rpc('rpc:settings.global.update', { updates: { language: 'en' } });
  await browser.close();
}
