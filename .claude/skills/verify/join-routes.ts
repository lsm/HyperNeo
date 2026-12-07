import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const [phase, cookieFile] = process.argv.slice(2);
const base = process.env.JOIN_BASE ?? '';
const host = new URL(base).host;
const owner = process.env.JOIN_OWNER_COOKIE ?? '';
const tailnet = process.env.JOIN_HTTPS_HOST ?? '';
const local = { host, origin: base };
const proxy = (client: string) => ({
  host: tailnet,
  origin: `https://${tailnet}`,
  'x-forwarded-proto': 'https',
  'x-forwarded-for': client,
});
let failed = 0;

const check = (name: string, expected: unknown, actual: unknown) => {
  const ok = JSON.stringify(expected) === JSON.stringify(actual);
  if (!ok) failed = 1;
  console.log(
    `${ok ? 'PASS' : 'FAIL'} ${name}: ${ok ? JSON.stringify(actual) : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`}`
  );
};

const keypair = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'der', type: 'spki' })).subarray(-32);
  return {
    key: raw.toString('base64url'),
    sign: (message: string) =>
      sign(null, Buffer.from(message, 'utf8'), privateKey).toString('base64url'),
  };
};

const post = async (path: string, body: unknown, headers: Record<string, string> = local) => {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: Record<string, unknown> = { error: text.slice(0, 60) };
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {}
  return {
    status: res.status,
    body: parsed,
    cookie: res.headers.get('set-cookie'),
  };
};

type Made = { requestId: string; bindNonce: string; matchCode: string };
const request = async (headers: Record<string, string> = local) => {
  const browser = keypair();
  const res = await post('/join/request', { browserKey: browser.key, browser: 'Verify' }, headers);
  return { browser, res, made: res.body as unknown as Made };
};
const poll = (browser: ReturnType<typeof keypair>, made: Made) =>
  post('/join/status', {
    requestId: made.requestId,
    signature: browser.sign(`join-poll:${made.requestId}:${made.bindNonce}`),
  });
const approve = (made: Made, code: string) =>
  post('/join/approve', { requestId: made.requestId, code }, { ...local, cookie: owner });
const complete = (
  browser: ReturnType<typeof keypair>,
  made: Made,
  secret: string,
  headers: Record<string, string> = local
) =>
  post(
    '/join/complete',
    {
      requestId: made.requestId,
      secret,
      signature: browser.sign(
        `join-complete:${made.requestId}:${made.bindNonce}:${createHash('sha256').update(secret).digest('hex')}`
      ),
    },
    headers
  );
const secret = () => randomBytes(32).toString('base64url');
const wrongCode = (code: string) => (code === 'BBBB' ? 'CCCC' : 'BBBB');

if (phase === 'first-device') {
  const { res } = await request();
  check('join while the first-device window is open', [409, 'first_device'], [res.status, res.body.error]);
  process.exit(failed);
}

for (const [name, headers] of [
  ['plain HTTP on a LAN host', { host: `box.lan:${new URL(base).port}`, origin: `http://box.lan:${new URL(base).port}` }],
  ['loopback with X-Forwarded-For', { ...local, 'x-forwarded-for': '203.0.113.9' }],
  ['no Origin', { host }],
  ['trusted HTTPS name without the proxy scheme', { host: tailnet, origin: `https://${tailnet}` }],
] as const) {
  const { res } = await request(headers);
  check(`refused: ${name}`, [403, 'transport_refused'], [res.status, res.body.error]);
}

const { browser, res: created, made } = await request();
check('loopback join request', [200, true], [created.status, /^[A-Z]{4}$/.test(made.matchCode)]);
check('signed poll while waiting', 'pending', (await poll(browser, made)).body.state);
check('poll signed by another key', 404, (await poll(keypair(), made)).status);
check('approve without a paired device', 403, (await post('/join/approve', { requestId: made.requestId, code: made.matchCode })).status);
check('complete before approval', [403, 'not_approved'], await complete(browser, made, secret()).then((r) => [r.status, r.body.error]));
check('approve with the typed match code', 200, (await approve(made, made.matchCode)).status);
check('signed poll after approval', 'approved', (await poll(browser, made)).body.state);
check('another browser completes with the request id', 403, (await complete(keypair(), made, secret())).status);
const mine = secret();
const done = await complete(browser, made, mine);
const cookie = done.cookie ?? '';
check('completion sets an HttpOnly device cookie', [200, true, false], [done.status, cookie.includes('HttpOnly'), cookie.includes('Secure')]);
writeFileSync(cookieFile, cookie.split(';')[0], { mode: 0o600 });
check('retry with the same secret sets the same cookie', true, (await complete(browser, made, mine)).cookie === cookie);
check('retry with another secret', [403, 'wrong_secret'], await complete(browser, made, secret()).then((r) => [r.status, r.body.error]));
check('signed poll after completion', 'granted', (await poll(browser, made)).body.state);

const denied = await request();
check('a wrong match code denies', [403, 'denied'], await approve(denied.made, wrongCode(denied.made.matchCode)).then((r) => [r.status, r.body.error]));
check('signed poll after denial', 'denied', (await poll(denied.browser, denied.made)).body.state);

const remote = await request(proxy('203.0.113.9'));
check('join through the trusted HTTPS proxy', 200, remote.res.status);
check('second request from the same client', 200, (await request(proxy('203.0.113.9'))).res.status);
check('third request from the same client', [429, 'address_busy'], await request(proxy('203.0.113.9')).then(({ res }) => [res.status, res.body.error]));
check('another client still gets a request', 200, (await request(proxy('198.51.100.4'))).res.status);
await approve(remote.made, remote.made.matchCode);
const secure = await complete(remote.browser, remote.made, secret(), proxy('203.0.113.9'));
check('HTTPS completion sets a Secure cookie', [200, true], [secure.status, (secure.cookie ?? '').includes('Secure')]);

const polled = await request(proxy('192.0.2.7'));
const statuses: number[] = [];
for (let index = 0; index < 61; index++) statuses.push((await poll(polled.browser, polled.made)).status);
check('61st signed poll in a minute', [200, 429], [statuses[59], statuses[60]]);

const bounded: number[] = [];
for (let index = 0; index < 22; index++) bounded.push((await complete(keypair(), polled.made, secret())).status);
check('completion attempts past the per-minute bound', 429, bounded.at(-1));
const pair = await post('/pair', { code: 'AAAA-BBBB' });
check('code pairing is not locked by join traffic', true, pair.status !== 429);
process.exit(failed);
