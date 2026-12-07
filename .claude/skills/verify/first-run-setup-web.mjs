import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const [port, run, mode] = process.argv.slice(2);
assert(port && port !== '8399' && run, 'Expected an isolated setup-link.sh run');
const cli = mode === '--cli';
const later = mode === '--later';
const base = `${cli || later ? 'http' : 'https'}://127.0.0.1:${port}`;
const link =
  cli || later
    ? readFileSync(`${run}/${later ? 'later' : 'cli'}-link`, 'utf8').trim()
    : `${base}/setup#${readFileSync(`${run}/data/setup-token`, 'utf8').trim()}`;
const token = new URL(link).hash.slice(1);
assert.equal(token.length, 43);
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.VERIFY_BROWSER || undefined,
});
try {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 390, height: 760 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const setup = page.waitForResponse(
    (reply) => reply.url() === `${base}/setup` && reply.request().method() === 'POST'
  );
  await page.goto(link);
  assert.equal((await setup).status(), 200);
  await page.getByLabel('Name this device').waitFor();
  assert.equal(new URL(page.url()).hash.length, 0);
  const device = (await context.cookies()).find((cookie) => cookie.name === 'hyperneo_device');
  assert(device?.httpOnly && device.secure === !(cli || later) && device.sameSite === 'Strict');
  console.log('PASS opening the link grants a browser cookie and removes the fragment before naming');

  let repeatGrants = 0;
  page.on('request', (request) => {
    if (request.url() === `${base}/setup` && request.method() === 'POST') repeatGrants++;
  });
  await page.reload();
  await page.getByLabel('Name this device').waitFor();
  assert.equal(new URL(page.url()).hash.length, 0);
  assert.equal(repeatGrants, 0);
  console.log('PASS reload keeps the authenticated setup window on device naming');

  if (later) {
    console.log('PASS the later-device link signs this browser in');
  } else if (cli) {
    const refused = await page.evaluate(() => new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://${location.host}/ws`);
      const timer = setTimeout(() => {
        socket.close();
        reject(new Error('Timed out checking the browser operation'));
      }, 5000);
      const id = 'verify-setup-link';
      socket.addEventListener('open', () => socket.send(JSON.stringify({
        id, type: 'REQ', sessionId: 'global', method: 'operation.invoke',
        data: { name: 'device.setup.link', input: {} },
        timestamp: new Date().toISOString(), version: '1.0.0',
      })));
      socket.addEventListener('message', ({ data }) => {
        const reply = JSON.parse(data);
        if (reply.requestId !== id && reply.id !== id) return;
        clearTimeout(timer);
        socket.close();
        resolve(reply.data?.accepted === false && reply.data?.reason === 'Local daemon credential required.');
      });
    }));
    assert(refused, 'The browser received no explicit local-credential refusal');
    console.log('PASS the paired browser cannot request a setup link over WebSocket');
  } else {
    await page.getByLabel('Name this device').fill('Setup browser');
    await page.getByRole('button', { name: 'Save and continue' }).click();
    await page.getByRole('button', { name: 'Sign in to Claude' }).waitFor();
    await page.getByRole('button', { name: 'Sign in to OpenAI' }).waitFor();
    assert.equal((await context.request.get(`${base}/ws`)).status(), 204);
    await page.getByRole('button', { name: 'Skip' }).click();
    await page.getByRole('button', { name: 'Start pairing' }).click();
    await page.getByRole('img', { name: /pairing qr/i }).waitFor();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('link', { name: 'Skip and open Neo' }).click();
    await page.getByRole('textbox', { name: 'Message Neo' }).waitFor();
    console.log('PASS naming advances to both model sign-ins, the phone QR opens, and Skip reaches Neo');
  }

  const replayContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const replay = await replayContext.newPage();
  replay.setDefaultTimeout(10_000);
  const refused = replay.waitForResponse(
    (reply) => reply.url() === `${base}/setup` && reply.request().method() === 'POST'
  );
  await replay.goto(link);
  assert.equal((await refused).status(), later ? 401 : 409);
  await replay
    .getByText(
      later
        ? 'This setup link is invalid or expired. Open a fresh setup link.'
        : 'This HyperNeo already has an owner. Ask them to allow this browser.'
    )
    .waitFor();
  if (later) await replay.getByRole('textbox', { name: 'Pairing code' }).waitFor();
  else await replay.getByRole('button', { name: 'Request to join', exact: true }).waitFor();
  assert.equal(new URL(replay.url()).pathname, '/pair');
  assert.equal(new URL(replay.url()).hash.length, 0);
  assert(!(await replayContext.cookies()).some((cookie) => cookie.name === 'hyperneo_device'));
  console.log(
    `PASS a used link shows the ${later ? 'expired-link' : 'owner'} wording and gives the second browser no cookie`
  );
} catch (error) {
  console.error(String(error).replaceAll(token, '[setup token]'));
  process.exitCode = 1;
} finally {
  await browser.close();
}
