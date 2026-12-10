import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const [port, run] = process.argv.slice(2);
assert(port && run && port !== '8399');
const { code, questionId, stored, language, apply } = JSON.parse(readFileSync(`${run}/fixture.json`, 'utf8'));
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER });
const observations = [];
const name = `setting-${stored}-shown-${language}`;
const expected = {
  en: { title: 'Apply these settings?', options: ['Apply these settings', 'Keep current settings'], sentences: [
    'Set “Merge policy” for synthetic/one to “CI and review bot approval”.',
    'Set “Merge policy” for synthetic/two to “Human approval”.',
    'review work in synthetic/one uses m1 from p1 on h1 at high effort up to 80% usage, then m2 from p2.',
    `to tell Neo after ${stored === 'en' ? 30 : 45} minutes when a line reaches a usage limit.`,
  ] },
  'zh-Hans': { title: '应用这些设置？', options: ['应用这些设置', '保留当前设置'], sentences: [
    '把 synthetic/one 的「合并规则」设为「CI 通过且审查机器人批准」。',
    '把 synthetic/two 的「合并规则」设为「人工批准」。',
    'synthetic/one 的 review 工作用 p1 的 m1（工具 h1，思考等级 high，用量上限 80%），然后 p2 的 m2。',
    `设为：线路用量到上限时，${stored === 'en' ? 30 : 45} 分钟后告诉 Neo。`,
  ] },
}[language];
try {
  const context = await browser.newContext();
  const pairing = await context.newPage();
  await pairing.goto(`http://127.0.0.1:${port}/pair#${code}`);
  await pairing.getByRole('button', { name: 'Pair this browser' }).click();
  await pairing.getByText('This browser is paired.').waitFor({ timeout: 10000 });
  await pairing.close();
  for (const width of [1280, 390]) {
    const page = await context.newPage();
    await page.setViewportSize({ width, height: 1100 });
    await page.goto(`http://127.0.0.1:${port}/neo`);
    if (width === 390) await page.getByRole('button', { name: /^(Your work|你的事)/ }).click();
    const body = page.locator(width === 390 ? '.neo-scene-sheet' : 'body').locator(`[data-human-queue] [data-ask-question="${questionId}"]`);
    await body.waitFor();
    if (width === 390) await page.waitForFunction(() => Math.abs(document.querySelector('.neo-scene-sheet').getBoundingClientRect().x) < 0.1);
    await page.screenshot({ path: `${run}/evidence/${name}-${width}.png`, fullPage: true });
    const observation = { width, text: await body.innerText(), tables: await body.locator('table').count(), changes: await body.locator('li').allTextContents() };
    observations.push(observation);
    writeFileSync(`${run}/evidence/${name}.json`, JSON.stringify(observations, null, 2));
    assert.equal(observation.tables, 0);
    assert.equal(observation.changes.length, 6);
    assert(observation.text.includes(expected.title));
    for (const sentence of expected.sentences) assert(observation.changes.some((change) => change.includes(sentence)), `${sentence}\n${observation.changes.join('\n')}`);
    const literals = await body.locator('code').allTextContents();
    for (const value of ['synthetic-bot', 'docs/**', 'label:needs-human', 'docs/a|b/**', 'docs/`draft`/**', 'docs\\windows/**']) assert(literals.includes(value), JSON.stringify(literals));
    for (const raw of ['review_bot', 'afterMinutes', '[{', '[object']) assert(!observation.text.includes(raw), raw);
    const bounds = await body.boundingBox();
    assert(bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
    for (const option of expected.options) assert(await body.getByRole('button', { name: new RegExp(`${option}$`) }).isEnabled());
    if (width === 390 && apply) {
      await body.getByRole('button', { name: new RegExp(`${expected.options[0]}$`) }).click();
      await body.waitFor({ state: 'detached' });
      await page.screenshot({ path: `${run}/evidence/answered-${language}.png`, fullPage: true });
    }
    await page.close();
  }
} finally { await browser.close(); }
