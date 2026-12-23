import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { connect, createServer } from 'node:net';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export async function verifyRelayEnrollmentPage(run, credential, expected, stackFile) {
  const { chromium } = createRequire(import.meta.url)('playwright');
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  assert.notEqual(port, 8399);
  const base = `http://127.0.0.1:${port}`;
  const daemon = spawn('bun', [
    '--preload', './packages/daemon/scripts/relay-v1-stack.ts',
    'packages/cli/main.ts', '--port', String(port), '--host', '127.0.0.1',
    '--db-path', join(run, 'data/daemon.db'),
  ], {
    env: { ...process.env, VERIFY_RELAY_STACK: stackFile },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const daemonExit = once(daemon, 'close');
  const lines = createInterface({ input: daemon.stdout });
  const ready = new Promise((resolve, reject) => {
    lines.on('line', (line) => {
      if (line.includes('Production server running')) resolve(true);
    });
    AbortSignal.timeout(15_000).addEventListener('abort', () => reject(new Error('Daemon ready timeout')));
  });
  let browser;
  let proxy;
  try {
    assert.equal(await Promise.race([ready, daemonExit.then(() => false)]), true);
    const host = 'proof.example';
    const key = join(run, 'tls.key');
    const cert = join(run, 'tls.crt');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', `/CN=${host}`, '-keyout', key, '-out', cert], { stdio: 'ignore' });
    const proxyHeaders = (incoming) => ({ ...incoming.headers, 'x-forwarded-proto': 'https' });
    proxy = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (incoming, outgoing) => {
      const upstream = request(base + incoming.url, { method: incoming.method, headers: proxyHeaders(incoming) }, response => {
        outgoing.writeHead(response.statusCode, response.headers);
        response.pipe(outgoing);
      });
      upstream.on('error', () => outgoing.writeHead(502).end());
      incoming.pipe(upstream);
    });
    proxy.on('upgrade', (incoming, socket, head) => {
      const upstream = connect(port, '127.0.0.1', () => {
        const headers = Object.entries(proxyHeaders(incoming)).map(([key, value]) => `${key}: ${value}`);
        upstream.write([`${incoming.method} ${incoming.url} HTTP/1.1`, ...headers, '', ''].join('\r\n'));
        upstream.write(head);
        socket.pipe(upstream).pipe(socket);
      });
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const secure = `https://${host}:${proxy.address().port}`;
    browser = await chromium.launch({
      executablePath: process.env.VERIFY_BROWSER,
      args: [`--host-resolver-rules=MAP ${host} 127.0.0.1`, '--no-proxy-server'],
    });
    const context = await browser.newContext({ viewport: { width: 1100, height: 900 }, ignoreHTTPSErrors: true });
    await context.addCookies([{ name: 'hyperneo_device', value: credential, url: base }]);
    await context.addCookies([{ name: 'hyperneo_device', value: credential, url: secure, secure: true }]);
    const decode = async (view, filename) => {
      const qr = join(run, filename);
      await view.getByRole('img', { name: 'Pairing QR code' }).screenshot({ path: qr });
      const payload = JSON.parse(execFileSync('swift', [
        '.claude/skills/verify/qr-read.swift', qr
      ], { encoding: 'utf8' }));
      assert.equal(payload.e_id, expected.e_id);
      assert.equal(payload.version, 1);
      assert.equal(payload.core_url, expected.core_url);
      assert.equal(payload.v, 2);
      assert.equal(typeof payload.t, 'string');
      return payload;
    };
    const relayPath = `Relay: ${new URL(expected.core_url).host}`;
    const local = await context.newPage();
    await local.goto(`${base}/settings?tab=devices`);
    await local.getByRole('button', { name: 'Start pairing' }).click();
    await local.getByText(relayPath, { exact: true }).waitFor();
    assert.equal((await decode(local, 'relay-loopback-qr.png')).a, undefined);
    await local.getByRole('button', { name: 'Pair by address' }).click();
    await local.getByText('Enter this pairing code:').waitFor();
    assert.equal(await local.getByRole('img', { name: 'Pairing QR code' }).count(), 0);
    await local.close();
    const page = await context.newPage();
    await page.goto(`${secure}/settings?tab=devices`);
    await page.getByRole('button', { name: 'Start pairing' }).click();
    await page.getByText(relayPath, { exact: true }).waitFor();
    assert.equal((await decode(page, 'relay-code.png')).a, secure);
    await page.getByRole('button', { name: 'Pair by address' }).click();
    await page.getByText('Enter this pairing code:').waitFor();
    assert.equal(await page.getByRole('img', { name: 'Pairing QR code' }).count(), 0);
    process.stdout.write('Decoded the relay-only Settings QR on loopback and the combined QR on HTTPS, then switched both to typed pairing\n');
  } finally {
    await browser?.close();
    if (proxy?.listening) await new Promise((resolve) => proxy.close(resolve));
    lines.close();
    daemon.kill();
    assert.deepEqual(await daemonExit, [0, null]);
  }
}
