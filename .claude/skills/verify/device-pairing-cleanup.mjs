import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const [port, run, shot] = process.argv.slice(2);
assert.notEqual(port, '8399');
assert.match(run, /\/hyperneo-verify\.[^/]+$/);
const base = `http://127.0.0.1:${port}`;
const { chromium } = createRequire(import.meta.url)('playwright');
const { WebSocket } = createRequire(resolve('packages/daemon/package.json'))('ws');
const cli = (args, status = 0) => {
  const result = spawnSync('bun', ['packages/cli/main.ts', ...args], {
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'test',
      HOME: join(run, 'home'),
      HYPERNEO_DATA_DIR: join(run, 'data'),
    },
    encoding: 'utf8',
  });
  assert.equal(result.status, status, `hyperneo ${args.slice(0, 2).join(' ')} exit`);
  return JSON.parse(result.stdout);
};
const first = cli(['pair', '--kind', 'human']);
const browser = await chromium.launch({ executablePath: process.env.VERIFY_BROWSER });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 940 } });
  const page = await context.newPage();
  const post = (path, data) =>
    context.request.post(`${base}${path}`, { data, headers: { origin: base } });
  assert.equal((await post('/pair', { code: first.code, name: 'Owner browser' })).status(), 200);

  const pendingCode = (name) => cli(['pair', '--kind', 'human', '--name', name]);
  const browserCode = pendingCode('Desktop typed request');
  const terminalCode = pendingCode('CLI typed request');
  const ticket = async (name) => {
    const issued = await post('/pair2/request', {});
    assert.equal(issued.status(), 200);
    const { requestId, ticket } = await issued.json();
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const phoneKey = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64url');
    const bound = await post('/pair2/bind', { ticket, phoneKey, name });
    assert.equal(bound.status(), 200);
    const { bindNonce } = await bound.json();
    const signature = sign(null, Buffer.from(`${requestId}:${bindNonce}`), privateKey).toString('base64url');
    return { requestId, phoneKey, signature };
  };
  const { requestId: browserTicket } = await ticket('Desktop QR request');
  const { requestId: terminalTicket } = await ticket('CLI QR request');
  const { requestId: approvedTicket } = await ticket('Approved QR request');
  assert.equal((await post('/pair2/approve', { requestId: approvedTicket })).status(), 200);
  const qr = await ticket('CLI unconfirmed QR phone');
  assert.equal((await post('/pair2/approve', { requestId: qr.requestId })).status(), 200);
  const completedQr = await fetch(`${base}/pair2/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify(qr),
  });
  assert.equal(completedQr.status, 200);
  const cliGrant = await completedQr.json();

  await page.goto(`${base}/settings?tab=devices`);
  const makeGrant = async (name) => {
    const advanced = page.getByText('Advanced', { exact: true });
    if (!(await advanced.evaluate((node) => node.parentElement.open))) await advanced.click();
    await page.getByLabel('Name', { exact: true }).fill(name);
    await page.getByRole('button', { name: 'Make pairing code' }).click();
    const codeLink = page.locator('a[href*="/pair#"]');
    await codeLink.waitFor();
    const code = new URL(await codeLink.getAttribute('href')).hash.slice(1);
    const response = await fetch(`${base}/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, name }),
    });
    assert.equal(response.status, 200);
    const grant = await response.json();
    assert.match(grant.deviceId, /^[0-9a-f-]{36}$/);
    await page.reload();
    return grant;
  };
  const desktopGrant = await makeGrant('Desktop unconfirmed phone');
  const confirmed = await makeGrant('Confirmed phone');
  const socket = new WebSocket(`${base.replace('http:', 'ws:')}/ws`, {
    headers: { authorization: `Bearer ${confirmed.credential}` },
  });
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  socket.close();
  assert(cli(['devices']).devices.find((device) => device.id === confirmed.deviceId).lastSeenAt);

  await page.getByText('Desktop unconfirmed phone', { exact: true }).waitFor();
  await page.screenshot({ path: join(run, 'evidence', shot), fullPage: true, animations: 'disabled' });
  const button = (name, on = page) => on.getByRole('button', { name, exact: true });
  assert.equal(await button('Remove Desktop unconfirmed phone').count(), 1, 'desktop Remove is missing');
  assert.equal(await button('Cancel Desktop typed request').count(), 1);
  assert.equal(await button('Cancel Desktop QR request').count(), 1);
  assert.equal(await button('Cancel Approved QR request').count(), 0);
  assert.equal(await button('Revoke Confirmed phone').count(), 1);
  assert.equal(await button('Remove Confirmed phone').count(), 0);

  await page.getByText('Advanced', { exact: true }).click();
  const terminalApproval = page.getByRole('switch', { name: 'Allow from the terminal' });
  assert.equal(await terminalApproval.getAttribute('aria-checked'), 'true');
  await terminalApproval.click();
  await page.locator('[role="switch"][aria-label="Allow from the terminal"][aria-checked="false"]').waitFor();
  const desktop = await browser.newContext();
  await desktop.addCookies([{
    url: base,
    name: 'hyperneo_device',
    value: readFileSync(join(run, 'data', 'local-rpc.credential'), 'utf8').trim(),
    httpOnly: true,
  }]);
  const desktopPage = await desktop.newPage();
  await desktopPage.goto(`${base}/settings?tab=devices`);
  await button('Cancel Desktop typed request', desktopPage).waitFor();
  assert.equal(await button('Allow Desktop typed request', desktopPage).count(), 0);

  const devices = cli(['devices']).devices;
  assert.equal(devices.find((device) => device.id === desktopGrant.deviceId).unconfirmed, true);
  assert.equal(devices.find((device) => device.id === cliGrant.deviceId).unconfirmed, true);
  assert.equal(devices.find((device) => device.id === confirmed.deviceId).unconfirmed, false);
  for (const prefix of ['local-rpc:', 'agent-read:']) {
    const internal = devices.find((device) => device.id.startsWith(prefix));
    assert.equal(internal?.unconfirmed, false, `${prefix} stays outside pairing cleanup`);
    assert.match(cli(['devices', 'remove', internal.id], 1).reason, /^not_found/);
  }
  const listed = cli(['devices', 'pending']);
  assert.deepEqual(listed.pending.map(({ id }) => id).sort(), [
    browserCode.codeId, terminalCode.codeId, browserTicket, terminalTicket,
  ].sort());
  assert.match(cli(['devices', 'cancel', approvedTicket], 1).reason, /^not_pending/);
  assert.match(cli(['devices', 'remove', confirmed.deviceId], 1).reason, /^not_found/);

  await button('Remove Desktop unconfirmed phone', desktopPage).click();
  await button('Confirm remove Desktop unconfirmed phone', desktopPage).click();
  await button('Cancel Desktop typed request', desktopPage).click();
  await button('Cancel Desktop typed request', desktopPage).waitFor({ state: 'detached' });
  await button('Cancel Desktop QR request', desktopPage).click();
  await button('Cancel Desktop QR request', desktopPage).waitFor({ state: 'detached' });

  for (const args of [
    ['remove', cliGrant.deviceId], ['cancel', terminalCode.codeId], ['cancel', terminalTicket],
  ]) assert.equal(cli(['devices', ...args]).ok, true);
  assert.deepEqual(cli(['devices', 'pending']).pending, []);
  for (const [grant, status] of [[desktopGrant, 401], [cliGrant, 401], [confirmed, 204]]) {
    const response = await fetch(`${base}/ws`, { headers: { authorization: `Bearer ${grant.credential}` } });
    assert.equal(response.status, status);
  }
  for (const code of [browserCode, terminalCode]) {
    const response = await fetch(`${base}/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: code.code, name: 'Cancelled typed request' }),
    });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error, 'code_denied');
  }
  for (const [id, state] of [[browserTicket, 'cancelled'], [terminalTicket, 'cancelled'], [approvedTicket, 'approved']]) {
    const response = await fetch(`${base}/pair2/status?requestId=${id}`);
    assert.equal((await response.json()).state, state);
  }
  console.log(JSON.stringify({ desktopRemoved: 1, cliRemoved: 1, desktopCancelled: 2, cliCancelled: 2, preserved: 2 }));
} finally {
  await browser.close();
}
