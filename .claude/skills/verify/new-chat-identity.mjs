import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const [port, run] = process.argv.slice(2);
assert(port && !['8399', '8499'].includes(port));
const phase = process.env.VERIFY_PHASE === 'before' ? 'before' : 'after';
const base = `http://127.0.0.1:${port}`;
const rpc = (method, params) =>
  JSON.parse(execFileSync('bun', ['.claude/skills/verify/rpc.ts', method, JSON.stringify(params)], { encoding: 'utf8' })).reply;
const sessionIds = () => rpc('rpc:session.list', {}).sessions.map((session) => session.id);
const { chromium } = createRequire(import.meta.url)(process.env.VERIFY_PLAYWRIGHT || 'playwright');
const browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER });
const observations = { phase, rpcNoIdentity: readFileSync(`${run}/evidence/rpc-no-identity.txt`, 'utf8').trim() };
try {
  const made = rpc('device.pair.create', { kind: 'human' });
  const pairing = await browser.newContext();
  const paired = await pairing.request.post(`${base}/pair`, { headers: { origin: base }, data: { code: made.code, name: 'Synthetic new-chat browser' } });
  assert.equal(paired.status(), 200);
  const storageState = await pairing.storageState();
  await pairing.close();
  for (const theme of ['light', 'dark']) {
    const context = await browser.newContext({ storageState, viewport: { width: 1280, height: 800 } });
    await context.addInitScript((value) => localStorage.setItem('theme', value), theme);
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    page.on('pageerror', (error) => console.error(String(error)));
    await page.goto(`${base}/sessions`);
    const prompt = page.getByPlaceholder('Ask anything to start a new chat...');
    await prompt.fill('Hello from the new-chat proof');
    const trigger = page.getByRole('button', { name: 'Choose model, client and thinking' });
    const start = page.getByRole('button', { name: 'Start chat' });
    await page.waitForTimeout(1500);
    const shot = (name) => page.screenshot({ path: `${run}/evidence/${phase}-${theme}-${name}.png` });
    observations[`${theme}.form`] = { trigger: (await trigger.textContent()).trim(), startDisabled: await start.isDisabled() };
    await shot('form');
    await trigger.click();
    await page.getByRole('button', { name: /^Model( & thinking)?,/ }).click();
    await shot('picker');
    const slider = page.getByRole('slider', { name: 'Thinking' });
    observations[`${theme}.picker`] = {
      thinkingLabel: (await page.getByTestId('thinking-slider-label').textContent())?.trim(),
    };
    if (phase === 'after') {
      assert.match(observations[`${theme}.form`].trigger, /Choose model/);
      assert.equal(observations[`${theme}.form`].startDisabled, true);
      assert.equal(observations[`${theme}.picker`].thinkingLabel, 'Choose');
      await page.getByRole('button', { name: /Sonnet/ }).first().click();
      assert.equal(await start.isDisabled(), true);
      await slider.focus();
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      observations[`${theme}.chosen`] = { trigger: (await trigger.textContent()).trim(), startDisabled: await start.isDisabled() };
      assert.equal(observations[`${theme}.chosen`].startDisabled, false);
      await shot('chosen');
      if (theme === 'light') {
        const before = new Set(sessionIds());
        await start.click();
        await page.waitForURL(/\/session\//);
        const created = sessionIds().filter((id) => !before.has(id));
        assert.equal(created.length, 1);
        const config = rpc('rpc:session.get', { sessionId: created[0] }).session.config;
        observations.created = { provider: config.provider, model: config.model, thinkingLevel: config.thinkingLevel };
        assert.equal(config.provider, 'anthropic');
        assert.equal(config.thinkingLevel, 'think16k');
      }
    }
    if (theme === 'light') {
      if (!page.url().includes('/session/')) {
        const id = rpc('rpc:session.create', { workspacePath: '/tmp', title: 'Quick create origin', config: { provider: 'anthropic', model: 'sonnet', thinkingLevel: 'off' } }).sessionId;
        await page.goto(`${base}/session/${id}`);
      }
      await page.waitForTimeout(1000);
      const before = sessionIds().length;
      await page.locator('body').click({ position: { x: 5, y: 400 } });
      await page.keyboard.press('Meta+KeyK');
      await page.getByText('New session', { exact: true }).click();
      await page.waitForTimeout(2000);
      observations.quickCreate = { url: new URL(page.url()).pathname, sessionsAdded: sessionIds().length - before };
      await page.screenshot({ path: `${run}/evidence/${phase}-${theme}-quick-create.png` });
      if (phase === 'after') {
        assert.equal(observations.quickCreate.url, '/sessions');
        assert.equal(observations.quickCreate.sessionsAdded, 0);
      }
    }
    await context.close();
  }
  if (phase === 'after') assert.match(observations.rpcNoIdentity, /identity_required/);
} finally {
  writeFileSync(`${run}/evidence/new-chat-identity.json`, JSON.stringify(observations, null, 2));
  await browser.close();
}
console.log(JSON.stringify(observations, null, 2));
