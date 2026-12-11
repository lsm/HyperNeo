import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const [port, ownerFile, shots] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const local = { host: `127.0.0.1:${port}`, origin: base, 'content-type': 'application/json' };
let failed = 0;
const check = (name, expected, actual) => {
  const ok = JSON.stringify(expected) === JSON.stringify(actual);
  if (!ok) failed = 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${ok ? JSON.stringify(actual) : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`}`);
};

const post = async (path, body) => {
  const res = await fetch(`${base}${path}`, { method: 'POST', headers: local, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => ({})), cookie: res.headers.get('set-cookie') };
};
const join = async (browser) => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const key = Buffer.from(publicKey.export({ format: 'der', type: 'spki' })).subarray(-32).toString('base64url');
  const created = await post('/join/request', { browserKey: key, browser });
  check(`${browser} asks to join`, 200, created.status);
  const made = created.body;
  const signed = (message) => sign(null, Buffer.from(message), privateKey).toString('base64url');
  return {
    ...made,
    poll: async () =>
      (await post('/join/status', { requestId: made.requestId, signature: signed(`join-poll:${made.requestId}:${made.bindNonce}`) })).body.state,
    complete: (secret) => {
      const hash = createHash('sha256').update(secret).digest('hex');
      return post('/join/complete', { requestId: made.requestId, secret, signature: signed(`join-complete:${made.requestId}:${made.bindNonce}:${hash}`) });
    },
  };
};
const wrong = (code) => (code === 'BBBB' ? 'CCCC' : 'BBBB');
const shot = (page, name) => (shots ? page.screenshot({ path: `${shots}/${name}.png` }) : null);

const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER || undefined });
try {
  const owner = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await owner.addCookies([{ name: 'hyperneo_device', value: readFileSync(ownerFile, 'utf8').trim(), url: base }]);
  const desk = await owner.newPage();
  desk.setDefaultTimeout(15_000);

  const first = await join('Firefox on Linux');
  const second = await join('Safari on iPad');
  await desk.goto(`${base}/`);
  const card = desk.getByRole('complementary', { name: 'Browsers asking to join' });
  await card.waitFor();
  check('card lists every waiting request with its own code entry', 2, await card.getByLabel('Code shown on the new browser').count());
  check('card shows time left', true, /\d:\d\d left/.test(await card.innerText()));
  await shot(desk, 'card-two-requests');

  await card.getByLabel('Code shown on the new browser').nth(1).fill(second.matchCode);
  await card.getByRole('button', { name: 'Approve' }).nth(1).click();
  await card.getByText('Approved. A new browser signs in on its own. On a new phone, tap Open before its time runs out.').waitFor();
  check('card approval reaches the requesting browser', 'approved', await second.poll());
  await shot(desk, 'card-approved');
  await desk.waitForTimeout(6000);
  check('card drops the approved request on the next read', 1, await card.getByLabel('Code shown on the new browser').count());

  const scan = async (requestId) => {
    const page = await owner.newPage();
    await page.setViewportSize({ width: 390, height: 760 });
    await page.goto(`${base}/join/approve#${requestId}`);
    return page;
  };
  let phone = await scan(first.requestId);
  await phone.getByText('Firefox on Linux').waitFor();
  check('approve link shows time left', true, /\d:\d\d left/.test(await phone.locator('main').innerText()));
  await phone.getByLabel('Code shown on the new browser').fill(wrong(first.matchCode));
  await phone.getByRole('button', { name: 'Approve' }).click();
  await phone.getByText('Wrong code, so the request was denied. The new browser can ask again.').waitFor();
  check('a wrong code denies the request', 'denied', await first.poll());
  await shot(phone, 'approve-link-denied');

  const third = await join('Chrome on Windows');
  phone = await scan(third.requestId);
  await phone.getByText('Chrome on Windows').waitFor();
  await shot(phone, 'approve-link');
  await phone.getByLabel('Code shown on the new browser').fill(third.matchCode.toLowerCase());
  await phone.getByRole('button', { name: 'Approve' }).click();
  await phone.getByText('Approved. A new browser signs in on its own. On a new phone, tap Open before its time runs out.').waitFor();
  const done = await third.complete(randomBytes(32).toString('base64url'));
  check('the approved browser completes and gets a cookie', [200, true], [done.status, !!done.cookie]);
  await shot(phone, 'approve-link-approved');

  phone = await scan(third.requestId);
  await phone.getByText('This request is no longer waiting. Ask the new browser to request again.').waitFor();
  check('a finished request is no longer offered', 0, await phone.getByRole('button', { name: 'Approve' }).count());

  const stranger = await browser.newContext({ viewport: { width: 390, height: 760 } });
  const unpaired = await stranger.newPage();
  const fourth = await join('Edge on Windows');
  await unpaired.goto(`${base}/join/approve#${fourth.requestId}`);
  await unpaired.getByText(`This device is not paired on 127.0.0.1:${port}.`, { exact: false }).waitFor();
  check('an unpaired phone gets no code entry', 0, await unpaired.getByRole('button', { name: 'Approve' }).count());
  await shot(unpaired, 'approve-link-not-paired');
} catch (error) {
  failed = 1;
  console.log(`FAIL ${error.message.split('\n')[0]}`);
  for (const context of browser.contexts())
    for (const page of context.pages()) await shot(page, `failure-${context.pages().indexOf(page)}`);
} finally {
  await browser.close();
}
console.log(failed ? 'join-approve-web: FAILED' : 'join-approve-web: all checks passed');
process.exit(failed);
