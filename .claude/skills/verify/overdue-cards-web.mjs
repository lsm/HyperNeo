import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const [port, run] = process.argv.slice(2);
assert(port && run && port !== '8399', 'pass isolated port and run directory');
const base = `http://127.0.0.1:${port}`;
const env = { ...process.env, NODE_ENV: 'test', VERIFY_PORT: port, HYPERNEO_DATA_DIR: `${run}/data` };
const rpc = (name, input = {}) => {
  const { reply } = JSON.parse(execFileSync('bun', ['.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], { encoding: 'utf8', env }));
  return reply.value ?? reply;
};
const { sessionId } = rpc('neo.open');
execFileSync('bun', ['.claude/skills/verify/overdue-cards-seed.ts', run, sessionId], { env, stdio: 'inherit' });
const cards = JSON.parse(readFileSync(`${run}/evidence/overdue-cards.json`, 'utf8'));
const pair = rpc('device.pair.create', { kind: 'human' });
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}) });
const NEO = 'Let Neo handle it now';
const DONE = 'Done, continue';
const expected = {
  en: {
    stuck: ['its worker hit a problem on the machine; the backup disk is not mounted; let Neo', NEO],
    human: ['its worker needs you; sign in to the registry; do that, then', DONE],
    finished: ['Every step of "Cache layer" is finished', NEO],
    message: ['Neo has not followed up on "Is the cache ready for the demo?"', NEO],
  },
  'zh-Hans': {
    stuck: ['已经一天没有进展；负责的会话在机器上遇到了问题；the backup disk is not mounted；', '让 Neo 现在处理'],
    human: ['负责的会话需要你来做一件事；sign in to the registry；做好后', '做好了，继续'],
    finished: ['“Cache layer”的步骤都做完了', '让 Neo 现在处理'],
    message: ['你说的“Is the cache ready for the demo?”，Neo 一天了还没有跟进', '让 Neo 现在处理'],
  },
};
const raised = {
  en: '"Stored step" has not moved for a day; it failed; this question still needs your answer',
  'zh-Hans': '“Stored step”已经一天没有进展；这一步失败了；这个问题还在等你回答',
};
const texts = {};
try {
  const pairing = await browser.newContext();
  const paired = await pairing.request.post(`${base}/pair`, {
    headers: { origin: base }, data: { code: pair.code, name: 'Synthetic overdue browser' },
  });
  assert.equal(paired.status(), 200);
  const storageState = await pairing.storageState();
  await pairing.close();
  for (const [language, rows] of Object.entries(expected)) {
    rpc('rpc:settings.global.update', { updates: { language } });
    for (const width of [1280, 390]) {
      const page = await browser.newPage({ storageState, viewport: { width, height: 1400 }, hasTouch: width === 390, locale: 'en-US' });
      await page.goto(`${base}/neo`);
      const chat = page.locator('[data-public-entry]').getByText(raised[language], { exact: true });
      await chat.waitFor();
      await chat.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${run}/evidence/overdue-raised-${language}-${width}.png` });
      if (width === 390) await page.getByRole('button', { name: language === 'en' ? /^Your work/ : /^你的事/ }).click();
      const cardOf = (name) => page.locator('[data-human-queue]').locator(`[data-ask-question="${cards[name]}"]`);
      for (const [name, [text, press]] of Object.entries(rows)) {
        const card = cardOf(name);
        await card.getByText(text).waitFor();
        texts[`${language}-${width}-${name}`] = await card.innerText();
        assert(await card.getByRole('button', { name: new RegExp(`${press}$`) }).isEnabled());
      }
      await cardOf('stored').getByText('What should happen to it?').waitFor();
      await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity));
      await page.screenshot({ path: `${run}/evidence/overdue-cards-${language}-${width}.png`, fullPage: true });
      if (language === 'zh-Hans' && width === 390)
        for (const [name, [, press]] of Object.entries(rows)) {
          await cardOf(name).getByRole('button', { name: new RegExp(`${press}$`) }).tap();
          await cardOf(name).waitFor({ state: 'detached' });
        }
      await page.close();
    }
  }
  const page = await browser.newPage({ storageState, viewport: { width: 1280, height: 1000 }, locale: 'en-US' });
  await page.goto(`${base}/neo`);
  const answered = {};
  for (const name of ['stuck', 'human', 'finished']) {
    const record = page.locator(`[data-chat-answer="${cards[name]}"]`);
    await record.click();
    const line = page.locator(`#neo-ref-question-${cards[name]} [data-question-answer]`);
    await line.waitFor();
    answered[name] = { work: await line.innerText(), chat: await record.innerText() };
    await line.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${run}/evidence/overdue-answered-zh-Hans-${name}.png` });
    await page.keyboard.press('Escape');
    await line.waitFor({ state: 'detached' });
  }
  const message = page.locator('[data-public-entry]').filter({ has: page.getByText(raised['zh-Hans'], { exact: true }) });
  const messageRef = await message.getAttribute('data-message-ref');
  await message.getByRole('button', { name: '回复 Neo 的消息' }).click();
  const composer = page.getByRole('textbox', { name: '给 Neo 发消息' });
  await composer.fill('我来看');
  await composer.press('Enter');
  const quote = page.locator(`[data-reply-to="message:${messageRef}"] [data-quote-bar]`);
  await quote.waitFor();
  await page.screenshot({ path: `${run}/evidence/overdue-raised-reply-zh-Hans.png` });
  assert((await quote.innerText()).includes(raised['zh-Hans']), `the sent reply quotes ${await quote.innerText()}`);
  await page.close();
  writeFileSync(`${run}/evidence/overdue-answered.json`, JSON.stringify(answered, null, 2));
  const stored = rpc('neo.question.answer', { questionId: cards.stored, answer: 'Leave it' });
  assert.equal(stored.ok, true);
  const answers = Object.fromEntries(Object.entries(cards).map(([name, questionId]) => [name, rpc('neo.question.get', { questionId }).question]));
  const record = rpc('neo.snapshot').answeredCards?.find((card) => card.questionId === cards.stuck);
  const told = execFileSync('bun', ['-e', `
    const { Database } = require('bun:sqlite');
    const db = new Database(process.argv[1], { readonly: true });
    const rows = [
      ...db.prepare("SELECT payload AS text FROM job_queue WHERE payload LIKE '%The human pressed%'").all(),
      ...db.prepare("SELECT sdk_message AS text FROM sdk_messages WHERE sdk_message LIKE '%The human pressed%'").all(),
    ];
    console.log(JSON.stringify(rows.map((row) => row.text)));
  `, `${run}/data/daemon.db`], { encoding: 'utf8', env });
  writeFileSync(`${run}/evidence/overdue-cards-web.json`, JSON.stringify({ texts, answers, record, told: JSON.parse(told) }, null, 2));
  for (const [name, { work, chat }] of Object.entries(answered)) {
    const press = expected['zh-Hans'][name][1];
    assert(chat.includes(press), `chat shows ${chat}`);
    assert(work.startsWith(`→ ${press}`), `answered card shows ${work}`);
  }
  assert.deepEqual(['stuck', 'human', 'finished', 'message'].map((name) => [answers[name].answer].flat()[0]), [NEO, DONE, NEO, NEO]);
  assert.equal(answers.stored.answer, 'Leave it');
  assert.equal(record?.picked[0]?.code?.code, 'question.overdueNeoPress');
  for (const line of ['Move todo stuck-step now', 'Send that worker on now with neo.todo.continue', 'Close matter finished-matter now', 'Answer message 10000000-0000-4000-8000-000000000004 now'])
    assert(told.includes(line), `Neo was not told: ${line}`);
  console.log('PASS: the chat message raising an open card and the one-day cards read in both languages at desktop and phone widths, each Chinese button told Neo what to do, the answered cards show that button, and a stored card was still answered.');
} finally {
  writeFileSync(`${run}/evidence/overdue-cards-texts.json`, JSON.stringify(texts, null, 2));
  rpc('rpc:settings.global.update', { updates: { language: 'en' } });
  await browser.close();
}
