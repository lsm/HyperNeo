import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const [port, run] = process.argv.slice(2);
assert(port && run && port !== '8399', 'pass isolated port and run directory');
const base = `http://127.0.0.1:${port}`;
const env = { ...process.env, HOME: run + '/home', PATH: run + '/bin:' + process.env.PATH, NODE_ENV: 'test', VERIFY_PORT: port, HYPERNEO_DATA_DIR: `${run}/data` };
const rpc = (name, input = {}) => {
  const { reply } = JSON.parse(execFileSync('bun', ['.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], { encoding: 'utf8', env }));
  return reply.value ?? reply;
};
const { sessionId } = rpc('neo.open');
const pair = rpc('device.pair.create', { kind: 'human' });
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}) });
const texts = {};
const expected = {
  en: ['Required checks pass on head', 'Review approved', 'Merge'],
  'zh-Hans': ['的必需检查已通过', '评审已批准', '合并'],
};
try {
  const sample = await browser.newPage({ viewport: { width: 360, height: 180 } });
  for (const [file, color] of [['old', '#bbb'], ['new', '#1754ab']]) {
    await sample.setContent(`<body style="display:grid;place-items:center;background:#f4f6fa"><button style="font:600 22px sans-serif;border:none;border-radius:12px;padding:16px 64px;color:white;background:${color}">Save</button>`);
    await sample.screenshot({path: run + '/' + file + '.png'});
  }
  await sample.close();
  execFileSync('bun', ['.claude/skills/verify/merge-signoff-card-seed.ts', run, sessionId], { env, stdio: 'inherit' });
  const { questionId, url } = JSON.parse(readFileSync(`${run}/evidence/merge-signoff-card.json`, 'utf8'));
  const pairing = await browser.newContext();
  const paired = await pairing.request.post(`${base}/pair`, {
    headers: { origin: base }, data: { code: pair.code, name: 'Synthetic sign-off browser' },
  });
  assert.equal(paired.status(), 200);
  const storageState = await pairing.storageState();
  await pairing.close();
  for (const [language, [checks, review, press]] of Object.entries(expected)) {
    rpc('rpc:settings.global.update', { updates: { language } });
    for (const width of [1280, 390]) {
      const page = await browser.newPage({ storageState, viewport: { width, height: 1000 }, hasTouch: width === 390, locale: 'en-US' });
      await page.goto(`${base}/neo`);
      if (width === 390) await page.getByRole('button', { name: language === 'en' ? /^Your work/ : /^你的事/ }).click();
      const card = page.locator('[data-human-queue]').locator(`[data-ask-question="${questionId}"]`);
      await card.getByText(checks).waitFor();
      const text = await card.innerText();
      texts[`${language}-${width}`] = text;
      assert(text.includes(review) && text.includes('a'.repeat(12)) && text.includes(url));
      if (language === 'zh-Hans') assert(!text.includes('Press Merge'));
      const button = card.getByRole('button', { name: new RegExp(`${press}$`) });
      assert(await button.isEnabled());
      await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity));
      await page.screenshot({ path: `${run}/evidence/merge-signoff-${language}-${width}.png`, fullPage: true });
      if (language === 'en') {
        const name = width === 390 ? 'After — new.png' : 'Before — old.png';
        await card.getByText(name, {exact: false}).first().click({ timeout: 5000 });
        const image = page.locator('img[src^="blob:"]').and(page.getByAltText(name));
        await image.waitFor({timeout: 6000});
        assert.equal(await image.evaluate(async el => { await el.decode(); return el.naturalWidth; }), 360);
        await page.screenshot({path: run + '/evidence/preview-' + width + '.png'});
      }
      if (language === 'zh-Hans' && width === 390) {
        await button.tap();
        await card.waitFor({ state: 'detached' });
      }
      await page.close();
    }
  }
  const { question } = rpc('neo.question.get', { questionId });
  const record = rpc('neo.snapshot').answeredCards?.find((card) => card.questionId === questionId);
  writeFileSync(`${run}/evidence/merge-signoff-web.json`, JSON.stringify({ texts, question, record }, null, 2));
  assert.deepEqual([question.answer].flat(), ['Merge']);
  assert.equal(record?.answeredBy, 'button');
  assert.equal(record.picked[0]?.code?.code, 'question.mergePress');
  console.log('PASS: the merge sign-off card reads in both languages at desktop and phone widths, and the Chinese button stores the answer Merge.');
} finally {
  writeFileSync(`${run}/evidence/merge-signoff-web-texts.json`, JSON.stringify(texts, null, 2));
  rpc('rpc:settings.global.update', { updates: { language: 'en' } });
  await browser.close();
}
