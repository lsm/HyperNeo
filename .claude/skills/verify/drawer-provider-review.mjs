import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const [port, output] = process.argv.slice(2);
assert(Number(port) > 0 && port !== '8399' && output);
const local = `http://127.0.0.1:${port}`;
const network = `http://drawer.test:${port}`;
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({
  executablePath: process.env.VERIFY_BROWSER,
  args: ['--host-resolver-rules=MAP drawer.test 127.0.0.1', '--no-proxy-server'],
});
const failures = [];
const check = (condition, finding) => {
  if (!condition) failures.push(finding);
};
const han = /\p{Script=Han}/u;

try {
  for (const [width, height] of [[390, 844], [1280, 900]]) {
    const context = await browser.newContext({ viewport: { width, height }, locale: 'en-US' });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    if (width === 390) {
      await page.goto(`${local}/pair#${process.env.PAIR_CODE}`);
      await page.getByLabel('Name for this browser').fill('Drawer proof browser');
      await page.getByRole('button', { name: 'Pair this browser' }).click();
      await page.getByText('This browser is paired.').waitFor();
    } else {
      await context.addCookies(await browser.contexts()[0].cookies(local));
    }
    for (const locale of ['en', 'zh-Hans']) {
      const chinese = locale === 'zh-Hans';
      const prefix = `${width}-${locale}`;
      const open = async (origin) => {
        await page.goto(`${origin}/neo`);
        await page.getByRole('button', { name: chinese ? '设置' : 'Settings', exact: true }).click();
      };
      await page.goto(`${local}/neo`);
      await page.getByRole('button', { name: /^(Settings|设置)$/ }).click();
      await page.locator('.neo-drawer select').first().selectOption(locale);
      await open(local);

      const drawer = page.locator('.neo-drawer');
      const capture = async (name) => {
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
        await page.screenshot({ path: join(output, `${prefix}-${name}.png`), animations: 'disabled' });
      };
      const providerRow = drawer.getByRole('button', { name: /AI (providers|服务商)/ });
      const openKimi = async () => {
        await providerRow.click();
        await drawer.getByRole('button', { name: /Kimi/ }).click();
      };
      const key = drawer.locator('#provider-api-key');
      const alert = drawer.getByRole('alert');
      const region = drawer.getByRole('combobox');

      await providerRow.waitFor();
      await capture('settings');
      check(!chinese || han.test(await providerRow.innerText()), `${prefix}: provider settings row`);
      await providerRow.click();
      await drawer.getByRole('button', { name: /Kimi/ }).waitFor();
      await capture('list');
      check(!chinese || han.test(await drawer.getByRole('button', { name: /OpenRouter/ }).innerText()), `${prefix}: provider list`);
      await drawer.getByRole('button', { name: /Kimi/ }).click();
      await key.waitFor();
      await capture('key');
      const form = await drawer.innerText();
      check(chinese ? /保存在运行 HyperNeo 的电脑上/.test(form) : /saved on the computer running HyperNeo/.test(form), `${prefix}: key storage`);
      check(!chinese || han.test(await key.getAttribute('placeholder')) && han.test(await region.innerText()), `${prefix}: key form`);

      let writes = 0;
      page.on('websocket', (socket) => socket.on('framesent', ({ payload }) => {
        if (typeof payload === 'string' && /"method":"providers\.(create|update)"/.test(payload)) writes++;
      }));
      await page.reload();
      await page.getByRole('button', { name: chinese ? '设置' : 'Settings', exact: true }).click();
      await openKimi();
      await key.fill('synthetic-refused-drawer-key');
      await drawer.locator('form button[type=submit]').click();
      await alert.waitFor();
      await capture('refusal');
      assert.match(await alert.innerText(), /provider refused|服务商拒绝/);
      check(!chinese || han.test(await alert.innerText()), `${prefix}: key refusal language`);
      await region.selectOption('global');
      await capture('switched');
      check(await alert.count() === 0, `${prefix}: refusal after region change`);
      assert.equal(writes, 1);
      assert.equal(await key.inputValue(), 'synthetic-refused-drawer-key');

      await context.addCookies((await context.cookies(local)).map(({ domain, ...cookie }) => ({
        ...cookie,
        domain: new URL(network).hostname,
      })));
      await open(network);
      await openKimi();
      await drawer.getByText(/HTTPS/).waitFor();
      await capture('unsafe');
      assert.equal(await drawer.locator('input[type=password]').count(), 0);
      assert.equal(writes, 1);
      check(await drawer.getByRole('button', { name: /^(Connection settings|连接设置)$/ }).count() === 1, `${prefix}: link to connection controls`);
      if (await drawer.getByRole('button', { name: /^(Connection settings|连接设置)$/ }).count()) {
        await drawer.getByRole('button', { name: /^(Connection settings|连接设置)$/ }).click();
        await drawer.getByRole('heading', { name: /^(Connection|连接)$/ }).waitFor();
        await drawer.getByRole('button', { name: /^(Reconnect|重新连接)$/ }).waitFor();
      }

      await open(local);
      await providerRow.click();
      await drawer.getByRole('button', { name: /^Claude/ }).click();
      await capture('claude');
      await drawer.getByRole('button', { name: /^(Sign in with Claude|使用 Claude 登录)$/ }).click();
      const callback = drawer.locator('#oauth-callback');
      await callback.waitFor();
      check(!chinese || han.test(await callback.getAttribute('placeholder')), `${prefix}: sign-in form language`);
      await capture('claude-code');
      await drawer.getByRole('button', { name: /^(Cancel|取消)$/ }).click();
      await key.waitFor();
    }
  }
} finally {
  await browser.close();
}
console.log(`Provider drawer findings: ${failures.length}`);
assert.deepEqual(failures, []);
