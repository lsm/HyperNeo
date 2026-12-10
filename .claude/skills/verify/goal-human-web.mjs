import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
const [port, run] = process.argv.slice(2);
assert(port && run && port !== '8399');
const log = readFileSync(`${run}/daemon.log`, 'utf8');
assert(log.includes('HyperNeo Test Server') && log.includes(`Database: ${run}/`));
function rpc(name, input) {
  const response = JSON.parse(execFileSync('bun', ['.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: port }, encoding: 'utf8',
  }));
  assert(!response.reply.error, JSON.stringify(response));
  return response.reply;
}
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true,
  ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
});
const observed = [];
const question = 'Which city do we sell in first?';
const settle = (page) => page.evaluate(async () => {
  await document.fonts.ready;
  await Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished));
});
try {
  const base = `http://127.0.0.1:${port}`;
  const pair = rpc('device.pair.create', { kind: 'human', name: 'Synthetic goals browser' });
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 }, locale: 'en-US' });
  const paired = await context.request.post(`${base}/pair`, {
    headers: { origin: base },
    data: { code: pair.code, name: 'Synthetic goals browser' },
  });
  assert.equal(paired.status(), 200);
  const page = await context.newPage();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto(`${base}/neo`);
    if (width === 390) await page.getByRole('button', { name: /^Your work/ }).click();
    await page
      .getByRole('navigation', { name: 'Work views' })
      .getByRole('button', { name: 'Goals', exact: true })
      .click();
    const section = page.getByRole('region', { name: 'Goals', exact: true });
    const needs = section.getByRole('region', { name: /^Needs you/ });
    const goal = needs.locator('[data-neo-goal]').filter({ hasText: 'Ten paying users' });
    await goal.getByText(question).waitFor();
    await goal.getByText('Needs your answer', { exact: true }).waitFor();
    await goal.getByText('Round 1', { exact: true }).waitFor();
    assert.equal(await goal.getByRole('textbox').count(), 0);
    assert.equal(await goal.getByRole('button', { name: 'Open the card' }).count(), 0);
    await goal.getByRole('button', { name: 'Reply in chat', exact: true }).waitFor();
    const box = await section.boundingBox();
    assert(box && box.x >= 0 && box.x + box.width <= width + 1, JSON.stringify(box));
    await settle(page);
    await page.screenshot({ path: `${run}/evidence/goal-human-${width}.png`, fullPage: true });
    observed.push({ width, view: 'list', text: await section.innerText() });
    await goal.getByRole('button', { name: 'Open goal Ten paying users' }).click();
    await section.getByRole('heading', { name: 'Ten paying users' }).waitFor();
    await section.locator('[data-goal-cards]').getByText(question).waitFor();
    const history = section.getByRole('region', { name: 'History' });
    await history.getByRole('button', { name: /^Round 1/ }).click();
    await history.getByText('Need the first city.').waitFor();
    await settle(page);
    await page.screenshot({ path: `${run}/evidence/goal-human-page-${width}.png`, fullPage: true });
    observed.push({ width, view: 'page', text: await section.innerText() });
  }
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto(`${base}/neo`);
  const tabs = page.getByRole('navigation', { name: 'Work views' });
  await tabs.getByRole('button', { name: 'Goals', exact: true }).click();
  const section = page.getByRole('region', { name: 'Goals', exact: true });
  const goal = section.locator('[data-neo-goal]').filter({ hasText: 'Ten paying users' });
  await goal.getByRole('button', { name: 'Open goal Ten paying users' }).click();
  await section.locator('[data-goal-cards]').getByRole('button', { name: 'Reply in chat' }).click();
  const input = page.locator('textarea#neo-thought');
  await page.waitForFunction(() => document.activeElement?.id === 'neo-thought');
  const composer = page.getByRole('region', { name: /^Replying to Neo:/ });
  await composer.getByText(question, { exact: false }).waitFor();
  await settle(page);
  await page.screenshot({ path: `${run}/evidence/goal-human-reply.png`, fullPage: true });
  observed.push({ state: 'reply in chat', text: await composer.innerText() });
  await input.fill('Berlin');
  await input.press('Enter');
  const { goalId } = JSON.parse(readFileSync(`${run}/evidence/goal-human.json`, 'utf8')).city;
  for (let tries = 0; rpc('goal.state.get', { goalId }).rounds.length < 2; tries++) {
    assert(tries < 120, 'the card reply did not start round 2');
    await page.waitForTimeout(500);
  }
  await section.getByRole('button', { name: 'Back to goals' }).click();
  await section.getByRole('region', { name: /^In progress/ }).getByRole('button', { name: 'Open goal Ten paying users' }).click();
  const history = section.getByRole('region', { name: 'History' });
  await history.getByRole('button', { name: /^Round 2/ }).waitFor();
  await history.getByText(`Asked you: ${question} → Berlin`).waitFor();
  await settle(page);
  await page.screenshot({ path: `${run}/evidence/goal-human-answered.png`, fullPage: true });
  observed.push({ state: 'answered', text: await section.innerText() });
  writeFileSync(`${run}/evidence/goal-human-web.json`, JSON.stringify(observed, null, 2));
  console.log(`PASS web: the goal sits in Needs you with its question card inline, and its page shows its rounds at desktop and phone width; its inline card's Reply in chat quoted the question in the composer, and that reply moved the goal to In progress with the answer in its History. ${run}/evidence/goal-human-web.json`);
} finally { await browser.close(); }
