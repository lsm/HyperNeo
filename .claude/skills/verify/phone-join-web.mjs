import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:https';
import { createRequire } from 'node:module';
import { connect } from 'node:net';

const [port, run, shots] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const hostname = 'browser-join.test';
const { chromium } = createRequire(import.meta.url)('playwright');
const qrcode = createRequire(new URL('../../../packages/web/package.json', import.meta.url))('qrcode-generator');
const server = createServer({ key: readFileSync(`${run}/tls.key`), cert: readFileSync(`${run}/tls.crt`) }, (incoming, outgoing) => {
  const upstream = request(base + incoming.url, { method: incoming.method, headers: { ...incoming.headers, 'x-forwarded-proto': 'https', 'x-forwarded-for': '203.0.113.8' } }, response => {
    outgoing.writeHead(response.statusCode, response.headers);
    response.pipe(outgoing);
  });
  upstream.on('error', () => outgoing.writeHead(502).end());
  incoming.pipe(upstream);
});
server.on('upgrade', (incoming, socket, head) => {
  const upstream = connect(Number(port), '127.0.0.1', () => {
    const headers = { ...incoming.headers, 'x-forwarded-proto': 'https', 'x-forwarded-for': '203.0.113.8' };
    upstream.write(`${incoming.method} ${incoming.url} HTTP/1.1\r\n${Object.entries(headers).map(([key, value]) => `${key}: ${value}`).join('\r\n')}\r\n\r\n`);
    upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `https://${hostname}:${server.address().port}`;
const browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER || undefined, args: [`--host-resolver-rules=MAP ${hostname} 127.0.0.1`, '--no-proxy-server'] });
const observed = {};
try {
  const owner = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await owner.newPage();
  await page.goto(`${base}/pair#${process.env.PAIR_CODE}`);
  await page.getByLabel('Name for this browser').fill('Phone join proof');
  await page.getByRole('button', { name: 'Pair this browser' }).click();
  await page.getByText('This browser is paired.').waitFor();
  await page.getByRole('link', { name: 'Open HyperNeo' }).click();
  await page.getByRole('textbox', { name: 'Message Neo', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Add a phone' }).click();
  await page.getByText('Open HyperNeo on its HTTPS address to add a phone.').waitFor();
  assert.equal(await page.getByRole('img', { name: /scan to join/i }).count(), 0);
  await page.screenshot({ path: `${shots}/loopback.png`, animations: 'disabled' });
  observed.loopback = 'guidance and no QR';
  const cookie = (await owner.cookies()).find(cookie => cookie.name === 'hyperneo_device');
  assert.ok(cookie);
  const settings = JSON.parse(execFileSync('bun', ['.claude/skills/verify/rpc.ts', 'rpc:settings.global.update', JSON.stringify({ updates: { allowedHosts: [hostname] } })], { encoding: 'utf8', env: { ...process.env, VERIFY_PORT: port, VERIFY_ORIGIN: base, VERIFY_CREDENTIAL: cookie.value } }));
  assert.equal(settings.reply.success, true);
  for (const [name, width, height] of [['desktop', 1280, 800], ['phone', 390, 844], ['dark', 390, 844], ['chinese', 390, 844]]) {
    const context = await browser.newContext({ viewport: { width, height }, ignoreHTTPSErrors: true, reducedMotion: 'reduce' });
    await context.addCookies([{ name: cookie.name, value: cookie.value, url: origin, httpOnly: true, secure: true, sameSite: 'Strict' }]);
    const remote = await context.newPage();
    await remote.goto(origin + '/');
    await remote.getByRole('textbox', { name: 'Message Neo', exact: true }).waitFor();
    await remote.getByRole('button', { name: 'Settings', exact: true }).click();
    await remote.getByRole('button', { name: 'Add a phone' }).click();
    if (name === 'dark') {
      await remote.getByRole('combobox', { name: 'Theme' }).selectOption('dark');
      await remote.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    }
    if (name === 'chinese') {
      await remote.getByRole('combobox', { name: 'Language' }).selectOption('zh-Hans');
      await remote.getByRole('combobox', { name: '语言' }).waitFor();
    }
    if (name === 'chinese') {
      await remote.getByRole('button', { name: '添加手机' }).waitFor();
      await remote.getByText('用手机扫这个码加入。').waitFor();
    }
    const image = remote.getByRole('img', { name: name === 'chinese' ? '扫描以加入 HyperNeo' : 'Scan to join HyperNeo' });
    await image.waitFor();
    const expected = qrcode(0, 'M');
    expected.addData(`hyperneo://join?a=${encodeURIComponent(origin)}`);
    expected.make();
    assert.equal(await image.getAttribute('src'), expected.createDataURL(5));
    const bounds = await remote.locator('.neo-drawer').boundingBox();
    assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width);
    const buttonBounds = await remote.getByRole('button', { name: name === 'chinese' ? '添加手机' : 'Add a phone' }).boundingBox();
    const imageBounds = await image.boundingBox();
    const connectionBounds = await remote.locator('.neo-drawer-row h3').first().boundingBox();
    assert(buttonBounds && imageBounds && connectionBounds);
    assert.equal(buttonBounds.x, connectionBounds.x);
    assert.equal(imageBounds.x, connectionBounds.x);
    await remote.screenshot({ path: `${shots}/${name}.png`, animations: 'disabled' });
    observed[name] = { path: '/', qrMatchesJoinOrigin: true, drawerFits: true };
    await context.close();
  }
  await page.reload();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '添加手机' }).click();
  await page.getByText('请通过 HTTPS 地址打开 HyperNeo 以添加手机。').waitFor();
  assert.equal(await page.getByRole('img', { name: '扫描以加入 HyperNeo' }).count(), 0);
  await page.screenshot({ path: `${shots}/chinese-loopback.png`, animations: 'disabled' });
  observed.chineseLoopback = 'translated guidance and no QR';
  observed.origin = origin;
  observed.passed = true;
  console.log('PASS 6: loopback guidance, HTTPS desktop, phone, dark and Chinese drawer, Chinese loopback');
} finally {
  writeFileSync(`${shots}/observed.json`, JSON.stringify(observed, null, 2));
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
