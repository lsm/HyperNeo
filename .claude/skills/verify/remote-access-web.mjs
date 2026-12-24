import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request as forward } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { connect } from 'node:net';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const [port, output] = process.argv.slice(2);
const run = process.env.RUN;
assert(port && output && run && process.env.VERIFY_BUN_DIR, 'usage: see journeys/relay-desktop-login.md');
assert.notEqual(port, '8399');
const evidence = resolve(output);
mkdirSync(evidence, { recursive: true });
for (const name of ['home', 'data']) mkdirSync(join(run, name), { recursive: true });
const data = join(run, 'data');
const base = `http://127.0.0.1:${port}`;
const listen = async (server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `https://127.0.0.1:${server.address().port}`;
};

const [key, cert] = ['tls.key', 'tls.crt'].map((name) => join(run, name));
const selfSigned =
  'req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=proof.test -addext subjectAltName=DNS:proof.test,IP:127.0.0.1';
execFileSync('openssl', [...selfSigned.split(' '), '-keyout', key, '-out', cert], {
  stdio: 'ignore',
});
const tls = { key: readFileSync(key), cert: readFileSync(cert) };
const grants = new Map();
const counts = { authorizations: 0, exchanges: 0, registrations: 0 };
let refuseRegistration = false;
const relay = createTlsServer(tls, (incoming, outgoing) => {
  const chunks = [];
  incoming.on('data', (chunk) => chunks.push(chunk));
  incoming.on('end', () => {
    const url = new URL(incoming.url, 'http://relay');
    const body = Buffer.concat(chunks).toString();
    const json = (status, value) =>
      outgoing.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === '/oauth/authorize') {
      counts.authorizations++;
      const code = randomUUID();
      grants.set(code, url.searchParams.get('code_challenge'));
      const callback = new URL(url.searchParams.get('redirect_uri'));
      callback.searchParams.set('code', code);
      callback.searchParams.set('state', url.searchParams.get('state'));
      return outgoing
        .writeHead(200, { 'content-type': 'text/html' })
        .end(`<title>Stand-in sign-in</title><a href="${callback}">Approve</a>`);
    }
    if (url.pathname === '/oauth/token') {
      const form = new URLSearchParams(body);
      const challenge = createHash('sha256').update(form.get('code_verifier')).digest('base64url');
      if (grants.get(form.get('code')) !== challenge) return json(400, { error: 'invalid_grant' });
      counts.exchanges++;
      return json(200, { access_token: 'stand-in', token_type: 'Bearer', expires_in: 600 });
    }
    if (url.pathname === '/v1/endpoints') {
      if (refuseRegistration) return json(503, { code: 'unavailable' });
      counts.registrations++;
      const key = Buffer.from(JSON.parse(body).signing_public_key, 'hex');
      return json(201, { endpoint_id: createHash('sha256').update(key).digest('hex') });
    }
    return json(404, { code: 'not_found' });
  });
});
const forwarded = { 'x-forwarded-proto': 'https', 'x-forwarded-for': '203.0.113.7' };
const proxy = createTlsServer(tls, (incoming, outgoing) => {
  const upstream = forward(
    base + incoming.url,
    { method: incoming.method, headers: { ...incoming.headers, ...forwarded } },
    (reply) => {
      outgoing.writeHead(reply.statusCode, reply.headers);
      reply.pipe(outgoing);
    }
  );
  upstream.on('error', () => outgoing.writeHead(502).end());
  incoming.pipe(upstream);
});
proxy.on('upgrade', (incoming, socket, head) => {
  const upstream = connect(Number(port), '127.0.0.1', () => {
    const headers = Object.entries({ ...incoming.headers, ...forwarded }).map(
      ([name, value]) => `${name}: ${value}`
    );
    upstream.write([`GET ${incoming.url} HTTP/1.1`, ...headers, '', ''].join('\r\n'));
    upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

const origin = await listen(relay);
await listen(proxy);
const remote = `https://proof.test:${proxy.address().port}`;
const env = {
  HOME: join(run, 'home'),
  PATH: `${process.env.VERIFY_BUN_DIR}:/usr/bin:/bin:/usr/sbin`,
  TMPDIR: process.env.TMPDIR ?? '/tmp',
  NODE_ENV: 'test',
  HYPERNEO_DATA_DIR: data,
  HYPERNEO_RELAY_ORIGIN: origin,
  NODE_EXTRA_CA_CERTS: cert,
};
const bun = join(process.env.VERIFY_BUN_DIR, 'bun');
assert(!(await fetch(base).catch(() => null)), `port ${port} is busy`);
const serve = `run packages/cli/main.ts --port ${port} --host 127.0.0.1 --db-path`;
const log = [];
let daemon;
let closed;
const startDaemon = async () => {
  daemon = spawn(bun, [...serve.split(' '), join(data, 'daemon.db')], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  daemon.stdout.on('data', (chunk) => log.push(chunk));
  daemon.stderr.on('data', (chunk) => log.push(chunk));
  closed = once(daemon, 'close');
  for (let tries = 0; ; tries++) {
    assert(tries < 60, `daemon not ready: ${Buffer.concat(log)}`);
    if ((await fetch(base).catch(() => null))?.ok) break;
    await new Promise((next) => setTimeout(next, 500));
  }
};
const stopDaemon = async () => {
  daemon.kill('SIGTERM');
  await closed;
};
let browser;
try {
  await startDaemon();
  const pairing = ['device.pair.create', '{"kind":"human","name":"Proof browser"}'];
  const pair = () =>
    execFileSync(bun, ['.claude/skills/verify/rpc.ts', ...pairing], {
      encoding: 'utf8',
      env: { ...env, VERIFY_PORT: port },
    }).match(/"code":\s*"([^"]+)"/)[1];
  const { chromium } = createRequire(import.meta.url)('playwright');
  browser = await chromium.launch({
    executablePath: process.env.VERIFY_BROWSER,
    args: ['--host-resolver-rules=MAP proof.test 127.0.0.1', '--no-proxy-server'],
  });
  const open = async (address, desktop) => {
    const context = await browser.newContext({
      viewport: { width: 1100, height: 900 },
      locale: 'en-US',
      ignoreHTTPSErrors: true,
    });
    if (desktop)
      await context.addInitScript(() => {
        window.__opened = [];
        window.__TAURI_INTERNALS__ = {
          invoke: async (command, args) => {
            if (command === 'plugin:shell|open') window.__opened.push(args.path);
            return null;
          },
          transformCallback: () => 0,
        };
      });
    const page = await context.newPage();
    const extra = [];
    context.on('page', (next) => extra.push(next));
    await page.goto(`${address}/pair#${pair()}`);
    await page.getByRole('button', { name: 'Pair this browser' }).click();
    await page.getByText('This browser is paired.').waitFor({ timeout: 10000 });
    await page.goto(`${address}/settings?tab=devices`);
    return { context, page, extra };
  };
  const section = (page) =>
    page
      .locator('section.st-sec')
      .filter({ has: page.getByRole('heading', { name: 'Remote access', exact: true }) });
  const shoot = async (page, name) => {
    await page.waitForTimeout(1500);
    const target = section(page);
    await target.scrollIntoViewIfNeeded();
    await target.screenshot({ path: join(evidence, `${name}.png`) });
    return (await target.innerText()).replace(/\n+/g, ' | ');
  };
  const result = {};

  const seenElsewhere = async (name) => {
    const away = await open(remote, false);
    await section(away.page).getByText('Turn it on in HyperNeo on the computer it runs on.').waitFor();
    assert.equal(await section(away.page).getByRole('button').count(), 0);
    result[name] = await shoot(away.page, name);
    await away.context.close();
  };
  await seenElsewhere('other-computer');

  const desktop = await open(base, true);
  const turnOn = (page) => section(page).getByRole('button', { name: 'Turn on' });
  await turnOn(desktop.page).waitFor();
  result.off = await shoot(desktop.page, 'off');
  await desktop.page.screenshot({ path: join(evidence, 'page.png'), fullPage: true });
  const approve = async (address) => {
    const system = await (await browser.newContext({ ignoreHTTPSErrors: true })).newPage();
    await system.goto(address);
    await system.getByRole('link', { name: 'Approve' }).click();
    return (await system.locator('body').innerText()).trim();
  };
  const signIn = async () => {
    await turnOn(desktop.page).click();
    await desktop.page.waitForFunction(() => window.__opened.length === 1);
    return desktop.page.evaluate(() => window.__opened[0]);
  };

  refuseRegistration = true;
  await approve(await signIn());
  await section(desktop.page).getByText('Sign-in did not finish.').waitFor();
  refuseRegistration = false;
  await stopDaemon();
  await startDaemon();
  await desktop.page.reload();
  await turnOn(desktop.page).waitFor();
  await desktop.page.waitForTimeout(5000);
  result.afterFailedSignIn = await shoot(desktop.page, 'after-failed-sign-in');
  assert.equal(await section(desktop.page).getByRole('status').innerText(), 'Off');
  assert.equal(await turnOn(desktop.page).count(), 1);

  const web = await open(base, false);
  const [tab] = await Promise.all([web.context.waitForEvent('page'), turnOn(web.page).click()]);
  await tab.getByRole('link', { name: 'Approve' }).waitFor();
  result.browser = { tabs: web.extra.length };
  await web.context.close();

  const address = await signIn();
  await section(desktop.page).getByRole('link', { name: 'Open the sign-in page' }).waitFor();
  result.waiting = await shoot(desktop.page, 'waiting');
  await seenElsewhere('other-computer-while-waiting');
  const opened = await desktop.page.evaluate(() => window.__opened);
  result.desktop = { windows: desktop.extra.length, openedInSystemBrowser: opened.length };
  assert.equal(desktop.extra.length, 0);

  result.callback = await approve(address);
  const on = () => section(desktop.page).getByRole('status').filter({ hasText: /^On$/ });
  await on().waitFor();
  await desktop.page.waitForTimeout(5000);
  result.on = await shoot(desktop.page, 'on');
  await desktop.page.reload();
  await on().waitFor();
  result.onAfterReload = await shoot(desktop.page, 'on-after-reload');
  await desktop.context.close();

  result.counts = counts;
  writeFileSync(join(evidence, 'result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
} finally {
  await browser?.close();
  if (daemon) await stopDaemon();
  writeFileSync(join(evidence, 'daemon.log'), Buffer.concat(log));
  relay.closeAllConnections();
  relay.close();
  proxy.closeAllConnections();
  proxy.close();
}
