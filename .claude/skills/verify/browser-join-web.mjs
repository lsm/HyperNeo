import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, request as forward } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { createRequire } from 'node:module';

const [port, run, shots] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const { chromium } = createRequire(import.meta.url)('playwright');
const qrcode = createRequire(new URL('../../../packages/web/package.json', import.meta.url))(
  'qrcode-generator'
);
const hostname = 'browser-join.test';
const servers = [];
const proxy = async (secure) => {
  const relay = (incoming, outgoing) => {
    const headers = {
      ...incoming.headers,
      'x-forwarded-proto': secure ? 'https' : 'http',
      'x-forwarded-for': '203.0.113.8',
    };
    const upstream = forward(base + incoming.url, { method: incoming.method, headers }, (response) => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    });
    upstream.on('error', () => outgoing.writeHead(502).end());
    incoming.pipe(upstream);
  };
  const server = secure
    ? createSecureServer({
        key: readFileSync(`${run}/tls.key`),
        cert: readFileSync(`${run}/tls.crt`),
      }, relay)
    : createServer(relay);
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `${secure ? 'https' : 'http'}://${hostname}:${server.address().port}`;
};
const browser = await chromium.launch({
  headless: true,
  args: [`--host-resolver-rules=MAP ${hostname} 127.0.0.1`, '--no-proxy-server'],
  executablePath: process.env.VERIFY_BROWSER || undefined,
});
let checks = 0;
const pass = (name) => console.log(`PASS ${++checks} ${name}`);
const snap = (page, label) => page.screenshot({ path: `${shots}/${label}.png` });
const open = async (context, path = '/', origin = base, withClock = false) => {
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  if (withClock) await page.clock.install();
  await page.goto(origin + path);
  return page;
};
let setupToken;
try {
  const context = await browser.newContext({ viewport: { width: 920, height: 720 } });
  const page = await open(context);
  const request = page.getByRole('button', { name: 'Request to join', exact: true });
  await request.waitFor();
  assert.equal(await page.getByRole('link', { name: 'Use a pairing code' }).count(), 0);
  await snap(page, 'request-to-join');
  const firstResponse = page.waitForResponse((response) => response.url().endsWith('/join/request'));
  await request.click();
  assert.equal((await firstResponse).status(), 409);
  await page.getByText(/run hyperneo open on the daemon/i).waitFor();
  pass('new daemon directs the first user to hyperneo open');
  await snap(page, 'first-device');

  const invalid = await open(await browser.newContext(), '/setup#invalid-setup-link');
  await invalid.getByText(/this setup link is invalid or expired/i).waitFor();
  await invalid.getByRole('button', { name: 'Request to join', exact: true }).waitFor();
  assert.equal(new URL(invalid.url()).hash, '');
  assert.equal(await invalid.getByRole('textbox', { name: 'Pairing code' }).count(), 0);
  pass('an invalid setup link shows its notice on the join page');
  await snap(invalid, 'invalid-setup');

  const owner = await browser.newContext();
  setupToken = readFileSync(`${run}/data/setup-token`, 'utf8').trim();
  const setup = await owner.request.post(base + '/setup', {
    headers: { origin: base },
    data: { token: setupToken },
  });
  assert.equal(setup.status(), 200, 'owner setup');
  const replay = await open(await browser.newContext(), `/setup#${setupToken}`);
  await replay.getByText(/already has an owner/).waitFor();
  await replay.getByRole('button', { name: 'Request to join', exact: true }).waitFor();
  assert.equal(new URL(replay.url()).hash, '');
  assert.equal(await replay.getByRole('textbox', { name: 'Pairing code' }).count(), 0);
  pass('a used first-device link opens the browser join page');
  const ownerCookie = (await owner.cookies()).find((cookie) => cookie.name === 'hyperneo_device');
  assert.ok(ownerCookie);
  const settings = JSON.parse(execFileSync('bun', [
    '.claude/skills/verify/rpc.ts',
    'rpc:settings.global.update',
    JSON.stringify({ updates: { allowedHosts: [hostname] } }),
  ], {
    encoding: 'utf8',
    env: {
      ...process.env, VERIFY_PORT: port, VERIFY_ORIGIN: base, VERIFY_CREDENTIAL: ownerCookie.value,
    },
  }));
  assert.equal(settings.reply.success, true, 'allow the synthetic HTTPS proxy');
  const approve = await open(owner, '/neo');
  const newContext = await browser.newContext({ viewport: { width: 920, height: 720 } });
  let privateKeyExtractable;
  await newContext.exposeFunction('recordJoinKeyExtractability', (extractable) => {
    privateKeyExtractable = extractable;
  });
  await newContext.addInitScript(() => {
    const generateKey = SubtleCrypto.prototype.generateKey;
    SubtleCrypto.prototype.generateKey = async function (...args) {
      const key = await generateKey.apply(this, args);
      if (key.privateKey?.algorithm.name === 'Ed25519')
        await window.recordJoinKeyExtractability(key.privateKey.extractable);
      return key;
    };
  });
  const calls = [];
  newContext.on('request', (outgoing) => {
    if (outgoing.url().startsWith(base + '/join/')) calls.push(outgoing.url().split('/').pop());
  });
  const newcomer = await open(newContext);
  const ask = newcomer.getByRole('button', { name: 'Request to join', exact: true });
  await ask.waitFor();
  assert.equal(calls.length, 0, 'loading does not create a request');
  const made = newcomer.waitForResponse((response) => response.url().endsWith('/join/request'));
  await ask.click();
  const receipt = await made;
  assert.equal(receipt.status(), 200);
  assert.equal(Buffer.from(receipt.request().postDataJSON().browserKey, 'base64url').length, 32);
  assert.equal(privateKeyExtractable, false, 'the Ed25519 private key is non-extractable');
  const { matchCode } = await receipt.json();
  await newcomer.getByText(matchCode, { exact: true }).waitFor();
  const timer = newcomer.getByText(/^[0-9]:[0-9]{2} left$/);
  const initialTime = await timer.innerText();
  await newcomer.waitForFunction((time) => {
    const countdown = document.querySelector('time');
    return countdown?.textContent && countdown.textContent !== time;
  }, initialTime);
  assert.equal(await newcomer.getByRole('img', { name: /scan/i }).count(), 0);
  pass('one click exports a raw 32-byte public key and keeps the private key non-extractable');
  pass('loopback shows the match code and countdown without a QR');
  await snap(newcomer, 'loopback-match');

  const card = approve.getByRole('complementary', { name: 'Browsers asking to join' });
  await card.getByLabel('Code shown on the new browser').fill(matchCode === 'BBBB' ? 'CCCC' : 'BBBB');
  await card.getByRole('button', { name: 'Approve' }).click();
  const again = newcomer.getByRole('button', { name: 'Request again', exact: true });
  await again.waitFor();
  assert.equal(calls.filter((call) => call === 'request').length, 1);
  await newcomer.getByText(/request was denied/i).waitFor();
  pass('wrong code denies the request and the browser waits for a new click');
  await snap(newcomer, 'request-again');
  await card.getByLabel('Code shown on the new browser').waitFor({ state: 'hidden' });

  const next = newcomer.waitForResponse((response) => response.url().endsWith('/join/request'));
  await again.click();
  const nextCode = (await (await next).json()).matchCode;
  await card.getByLabel('Code shown on the new browser').fill(nextCode);
  const completions = [];
  await newcomer.route('**/join/complete', async (route) => {
    completions.push(route.request().postDataJSON());
    if (completions.length === 1) {
      const committed = await route.fetch();
      assert.equal(committed.status(), 200);
      await newcomer.context().clearCookies();
      await route.abort();
    } else {
      await route.continue();
    }
  });
  const authenticated = newcomer.waitForResponse(
    (response) => response.url() === base + '/ws' && response.status() === 204
  );
  await card.getByRole('button', { name: 'Approve' }).click();
  await authenticated;
  assert.equal(completions.length, 2);
  assert.ok(
    completions[0].secret === completions[1].secret &&
      completions[0].signature === completions[1].signature,
    'retry keeps the original secret and signature'
  );
  assert.equal(calls.filter((call) => call === 'request').length, 2);
  pass('correct code signs in the new browser after a lost completion response');

  const old = await browser.newContext({ viewport: { width: 920, height: 720 } });
  await old.addInitScript(() => {
    Object.defineProperty(SubtleCrypto.prototype, 'generateKey', {
      value: () => Promise.reject(new DOMException('Unsupported algorithm', 'NotSupportedError')),
    });
  });
  const oldPage = await open(old);
  await oldPage.getByText(/browser is too old/i).waitFor();
  assert.equal(await oldPage.getByRole('button', { name: 'Request to join' }).count(), 0);
  pass('browser without WebCrypto Ed25519 gets the fallback');
  await snap(oldPage, 'browser-too-old');
  const remote = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 390, height: 760 },
  });
  const https = await proxy(true);
  const httpsPage = await open(remote, '/', https, true);
  let remoteRequests = 0;
  httpsPage.on('request', (request) => {
    if (request.url() === https + '/join/request') remoteRequests++;
  });
  const remoteReceipt = httpsPage.waitForResponse((response) => response.url() === https + '/join/request');
  await httpsPage.getByRole('button', { name: 'Request to join', exact: true }).click();
  const response = await remoteReceipt;
  assert.equal(response.status(), 200);
  const remoteDetails = await response.json();
  const qrImage = httpsPage.getByRole('img', { name: /scan/i });
  await qrImage.waitFor();
  const expected = qrcode(0, 'M');
  expected.addData(`${https}/join/approve#${remoteDetails.requestId}`);
  expected.make();
  assert.ok(await qrImage.getAttribute('src') === expected.createDataURL(5));
  pass('trusted HTTPS shows a QR that opens the approval link on the same address');
  await snap(httpsPage, 'https-qr');
  await httpsPage.clock.fastForward(92_000);
  await httpsPage.getByRole('button', { name: 'Request again', exact: true }).waitFor();
  await httpsPage.getByText('This request expired.').waitFor();
  assert.equal(remoteRequests, 1, 'expiry does not create a request');
  pass('expiry displays Request again');
  await snap(httpsPage, 'expired');

  const http = await proxy(false);
  let plainRequests = 0;
  await remote.route(http + '/join/request', (route) => {
    plainRequests++;
    return route.continue();
  });
  const httpPage = await open(remote, '/', http);
  await httpPage.getByText(/open hyperneo on its https address/i).waitFor();
  assert.equal(await httpPage.getByRole('button', { name: 'Request to join' }).count(), 0);
  assert.equal(plainRequests, 0);
  pass('remote HTTP offers HTTPS and SSH instructions without making a request');
  await snap(httpPage, 'http-notice');

  const codeLinkContext = await browser.newContext();
  const oldEntry = await open(codeLinkContext, '/pair?code');
  await oldEntry.getByRole('button', { name: 'Request to join', exact: true }).waitFor();
  assert.equal(await oldEntry.getByRole('textbox', { name: 'Pairing code' }).count(), 0);
  pass('the old code-entry URL opens the join page without a code field');
  await snap(oldEntry, 'old-code-entry');

  const linked = await open(codeLinkContext, '/pair#ZZZZZZZZZZ');
  const confirm = linked.getByRole('button', { name: 'Pair this browser' });
  await confirm.waitFor();
  assert.equal(await linked.getByRole('textbox', { name: 'Pairing code' }).count(), 0);
  await confirm.click();
  await linked.getByText(/that code is wrong or expired/i).waitFor();
  assert.equal(new URL(linked.url()).hash, '');
  pass('a pairing link uses its embedded code without showing a code field');
} catch (error) {
  console.error(setupToken ? String(error).replaceAll(setupToken, '[setup token]') : String(error));
  process.exitCode = 1;
} finally {
  await browser.close();
  for (const server of servers) server.close();
  console.log(`Browser join checks completed: ${checks}`);
}
