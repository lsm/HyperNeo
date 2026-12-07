import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const [port, run, mode] = process.argv.slice(2);
assert(port && port !== '8399' && run, 'Expected an isolated setup-link.sh run');
const cli = mode === '--cli';
const base = `${cli ? 'http' : 'https'}://127.0.0.1:${port}`;
const link = cli
  ? readFileSync(`${run}/cli-link`, 'utf8').trim()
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
  assert(device?.httpOnly && device.secure === !cli && device.sameSite === 'Strict');
  console.log('PASS opening the link grants a browser cookie and removes the fragment before naming');

  if (!cli) {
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
  assert.equal((await refused).status(), 409);
  await replay
    .getByText('This HyperNeo already has an owner. Ask them to allow this browser.')
    .waitFor();
  await replay.getByRole('textbox', { name: 'Pairing code' }).waitFor();
  assert.equal(new URL(replay.url()).pathname, '/pair');
  assert.equal(new URL(replay.url()).hash.length, 0);
  assert(!(await replayContext.cookies()).some((cookie) => cookie.name === 'hyperneo_device'));
  console.log('PASS a used link shows the owner wording and gives the second browser no cookie');
} catch (error) {
  console.error(String(error).replaceAll(token, '[setup token]'));
  process.exitCode = 1;
} finally {
  await browser.close();
}
