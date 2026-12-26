import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, randomBytes, sign as edSign } from 'node:crypto';
import { DbGateway } from '../../../../src/storage/db-gateway/db-gateway';
import { createTables, runMigrations } from '../../../../src/storage/schema';
import { Database } from '../../../../src/storage/sqlite-compat';
import { createJoinRoute } from '../../../../src/lib/pairing/join-route';

const PORT = 9283;
const LOCAL = `localhost:${PORT}`;
const TAILNET = 'box.tail1234.ts.net';

function browserKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'der', type: 'spki' })).subarray(-32);
  return {
    key: raw.toString('base64url'),
    sign: (message: string) =>
      edSign(null, Buffer.from(message, 'utf8'), privateKey).toString('base64url'),
  };
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

type Made = { requestId: string; bindNonce: string; matchCode: string; expiresAt: number };

describe('/join routes', () => {
  let writer: Database;
  let gateway: DbGateway;
  let route: ReturnType<typeof createJoinRoute>;
  let now = 1_000_000;
  let approver = '';

  const localHeaders = { host: LOCAL, origin: `http://${LOCAL}` };
  const proxyHeaders = (client: string) => ({
    host: TAILNET,
    origin: `https://${TAILNET}`,
    'x-forwarded-proto': 'https',
    'x-forwarded-for': client,
  });

  const post = async (
    path: string,
    body: unknown,
    headers: Record<string, string> = localHeaders,
    peer: string | null = '127.0.0.1'
  ) => {
    const res = await route(
      new Request(`http://${headers.host ?? LOCAL}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
      peer
    );
    if (!res) throw new Error(`${path} is not a join route`);
    return res;
  };

  const rowCount = () =>
    (writer.prepare('SELECT COUNT(*) AS n FROM pairing_requests').get() as { n: number }).n;

  const seedHuman = () => {
    const id = crypto.randomUUID();
    writer
      .prepare(
        "INSERT INTO paired_devices (id, name, kind, secret_hash, created_at, owner) VALUES (?, 'Phone', 'human', ?, ?, 1)"
      )
      .run(id, `hash-${id}`, now);
    return id;
  };

  const create = async (
    browser = browserKeypair(),
    headers: Record<string, string> = localHeaders
  ) => {
    const res = await post('/join/request', { browserKey: browser.key }, headers);
    expect(res.status).toBe(200);
    return { browser, made: (await res.json()) as Made };
  };

  const poll = (browser: ReturnType<typeof browserKeypair>, made: Made) =>
    post('/join/status', {
      requestId: made.requestId,
      signature: browser.sign(`join-poll:${made.requestId}:${made.bindNonce}`),
    });

  const complete = (
    browser: ReturnType<typeof browserKeypair>,
    made: Made,
    secret: string,
    headers: Record<string, string> = localHeaders
  ) =>
    post(
      '/join/complete',
      {
        requestId: made.requestId,
        secret,
        signature: browser.sign(
          `join-complete:${made.requestId}:${made.bindNonce}:${sha256(secret)}`
        ),
      },
      headers
    );

  const approve = (made: Made, code: string, device: string | null = approver) =>
    post(
      '/join/approve',
      { requestId: made.requestId, code },
      device ? { ...localHeaders, 'x-test-device': device } : localHeaders
    );

  beforeEach(() => {
    now = 1_000_000;
    writer = new Database(':memory:');
    runMigrations(writer, () => {});
    createTables(writer);
    gateway = new DbGateway(':memory:', writer);
    approver = seedHuman();
    route = createJoinRoute({
      db: gateway,
      now: () => now,
      port: () => PORT,
      httpsHosts: () => [TAILNET],
      authenticate: async (req) => {
        const id = req.headers.get('x-test-device');
        return id ? { deviceId: id, kind: 'human' } : null;
      },
    });
  });

  afterEach(async () => {
    await gateway.close();
    writer.close();
  });

  test('malformed requests return only a non-cacheable JSON error', async () => {
    const reply = await post('/join/request', {});
    expect(reply.status).toBe(400);
    expect(reply.headers.get('cache-control')).toBe('no-store');
    expect(reply.headers.get('content-type')).toBe('application/json');
    expect(reply.headers.has('set-cookie')).toBe(false);
    expect(await reply.json()).toEqual({ error: 'invalid_request' });
  });

  test('a local browser asks, a paired human types its code, and completion signs it in', async () => {
    const { browser, made } = await create();
    expect(made.matchCode).toMatch(/^[A-Z]{4}$/);
    expect(await (await poll(browser, made)).json()).toMatchObject({ state: 'pending' });

    expect((await approve(made, made.matchCode)).status).toBe(200);
    expect(await (await poll(browser, made)).json()).toMatchObject({ state: 'approved' });

    const secret = randomBytes(32).toString('base64url');
    const done = await complete(browser, made, secret);
    expect(done.status).toBe(200);
    const cookie = done.headers.get('set-cookie') ?? '';
    expect(cookie).toContain(`=${secret}`);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).not.toContain('Secure');
    expect(await (await poll(browser, made)).json()).toMatchObject({ state: 'granted' });

    const again = await complete(browser, made, secret);
    expect(again.headers.get('set-cookie')).toBe(cookie);
  });

  test('a wrong code denies the request and completion is refused', async () => {
    const { browser, made } = await create();
    const wrong = made.matchCode === 'BBBB' ? 'CCCC' : 'BBBB';
    expect((await approve(made, wrong)).status).toBe(403);
    expect(await (await poll(browser, made)).json()).toMatchObject({ state: 'denied' });
    const done = await complete(browser, made, randomBytes(32).toString('base64url'));
    expect(done.status).toBe(403);
    expect(done.headers.get('set-cookie')).toBeNull();
  });

  test('only a paired human may approve', async () => {
    const { made } = await create();
    expect((await approve(made, made.matchCode, null)).status).toBe(403);
    expect((await approve(made, made.matchCode, 'local-rpc:web')).status).toBe(403);
  });

  test('paired humans list the join requests still waiting for a code', async () => {
    const pending = (device: string | null = approver) =>
      post(
        '/join/pending',
        {},
        device ? { ...localHeaders, 'x-test-device': device } : localHeaders
      );
    const waiting = await create();
    const approved = await create(browserKeypair(), proxyHeaders('203.0.113.9'));
    await approve(approved.made, approved.made.matchCode);

    const listed = await pending();
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({
      now,
      requests: [
        {
          requestId: waiting.made.requestId,
          browser: 'Browser',
          address: '127.0.0.1',
          expiresAt: waiting.made.expiresAt,
        },
      ],
    });
    expect((await pending(null)).status).toBe(403);
    expect((await pending('local-rpc:web')).status).toBe(403);

    now = waiting.made.expiresAt;
    expect(await (await pending()).json()).toEqual({ now, requests: [] });
  });

  test('another browser that knows only the request id cannot complete', async () => {
    const { made } = await create();
    await approve(made, made.matchCode);
    const done = await complete(browserKeypair(), made, randomBytes(32).toString('base64url'));
    expect(done.status).toBe(403);
    expect(done.headers.get('set-cookie')).toBeNull();
  });

  test('a new daemon refuses a join request', async () => {
    writer.prepare('DELETE FROM paired_devices').run();
    const res = await post('/join/request', { browserKey: browserKeypair().key });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'first_device' });
  });

  test.each([
    ['plain HTTP on a LAN host', { host: `box.lan:${PORT}`, origin: `http://box.lan:${PORT}` }],
    [
      'a loopback request carrying forwarding headers',
      { ...localHeaders, 'x-forwarded-for': '203.0.113.9' },
    ],
    ['a loopback request with Forwarded', { ...localHeaders, forwarded: 'for=203.0.113.9' }],
    ['a loopback Host on another port', { host: 'localhost:1', origin: 'http://localhost:1' }],
    ['an Origin on another port', { host: LOCAL, origin: 'http://localhost:1' }],
    ['an https Origin over local HTTP', { host: LOCAL, origin: `https://${LOCAL}` }],
    ['no Origin', { host: LOCAL }],
    [
      'the trusted HTTPS name without the proxy scheme',
      { host: TAILNET, origin: `https://${TAILNET}` },
    ],
    [
      'the trusted HTTPS name with an http scheme',
      { ...proxyHeaders('203.0.113.9'), 'x-forwarded-proto': 'http' },
    ],
    [
      'an untrusted name through the proxy',
      { ...proxyHeaders('203.0.113.9'), host: 'evil.example', origin: 'https://evil.example' },
    ],
  ])('refuses %s and makes no request', async (_name, headers) => {
    const res = await post('/join/request', { browserKey: browserKeypair().key }, headers);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'transport_refused' });
    expect(rowCount()).toBe(0);
  });

  test('a remote peer with a loopback Host is refused', async () => {
    const res = await post(
      '/join/request',
      { browserKey: browserKeypair().key },
      localHeaders,
      '192.168.1.20'
    );
    expect(res.status).toBe(403);
    expect(rowCount()).toBe(0);
  });

  test('through the trusted HTTPS proxy each client address gets its own share', async () => {
    const first = proxyHeaders('203.0.113.9');
    await create(browserKeypair(), first);
    await create(browserKeypair(), first);
    const third = await post('/join/request', { browserKey: browserKeypair().key }, first);
    expect(third.status).toBe(429);

    const { browser, made } = await create(browserKeypair(), proxyHeaders('198.51.100.4'));
    await approve(made, made.matchCode);
    const done = await complete(
      browser,
      made,
      randomBytes(32).toString('base64url'),
      proxyHeaders('198.51.100.4')
    );
    expect(done.status).toBe(200);
    expect(done.headers.get('set-cookie')).toContain('Secure');
  });

  test('polls are bounded per request and only signed polls count', async () => {
    const { browser, made } = await create();
    const other = await create();
    for (let index = 0; index < 100; index++) {
      const unsigned = await post('/join/status', {
        requestId: made.requestId,
        signature: browserKeypair().sign(`join-poll:${made.requestId}:${made.bindNonce}`),
      });
      expect(unsigned.status).toBe(404);
    }
    let limited = 0;
    for (let index = 0; index < 70; index++)
      if ((await poll(browser, made)).status === 429) limited++;
    expect(limited).toBe(10);
    expect((await poll(other.browser, other.made)).status).toBe(200);

    now += 60_001;
    expect((await poll(browser, made)).status).toBe(200);
  });

  test('completion attempts are bounded per minute', async () => {
    const { made } = await create();
    const statuses: number[] = [];
    for (let index = 0; index < 25; index++)
      statuses.push(
        (await complete(browserKeypair(), made, randomBytes(32).toString('base64url'))).status
      );
    expect(statuses.filter((status) => status === 429)).toHaveLength(5);

    now += 60_001;
    const { browser, made: fresh } = await create();
    await approve(fresh, fresh.matchCode);
    expect((await complete(browser, fresh, randomBytes(32).toString('base64url'))).status).toBe(
      200
    );
  });

  test('a GET is not a join route', async () => {
    const res = await route(
      new Request(`http://${LOCAL}/join/approve`, { headers: localHeaders }),
      '127.0.0.1'
    );
    expect(res).toBeNull();
  });
});
