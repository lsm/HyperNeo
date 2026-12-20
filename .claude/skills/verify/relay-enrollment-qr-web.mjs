import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export async function verifyRelayEnrollmentPage(run, credential, expectedEndpoint) {
  const { chromium } = createRequire(import.meta.url)('playwright');
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  assert.notEqual(port, 8399);
  const base = `http://127.0.0.1:${port}`;
  const daemon = spawn('bun', [
    'packages/cli/main.ts', '--port', String(port), '--host', '127.0.0.1',
    '--db-path', join(run, 'data/daemon.db'),
  ], { stdio: ['ignore', 'pipe', 'inherit'] });
  const daemonExit = once(daemon, 'close');
  const lines = createInterface({ input: daemon.stdout });
  const ready = new Promise((resolve, reject) => {
    lines.on('line', (line) => {
      if (line.includes('Production server running')) resolve(true);
    });
    AbortSignal.timeout(15_000).addEventListener('abort', () => reject(new Error('Daemon ready timeout')));
  });
  let browser;
  try {
    assert.equal(await Promise.race([ready, daemonExit.then(() => false)]), true);
    browser = await chromium.launch({ executablePath: process.env.VERIFY_BROWSER });
    const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
    await context.addCookies([{ name: 'hyperneo_device', value: credential, url: base }]);
    const page = await context.newPage();
    await page.goto(`${base}/settings?tab=devices`);
    await page.getByRole('button', { name: 'Start pairing' }).click();
    await page.getByText(/^Relay: /).waitFor();
    const qr = join(run, 'relay-code.png');
    await page.getByRole('img', { name: 'Pairing QR code' }).screenshot({ path: qr });
    const payload = JSON.parse(execFileSync('swift', ['.claude/skills/verify/qr-read.swift', qr], { encoding: 'utf8' }));
    assert.equal(payload.e_id, expectedEndpoint);
    assert.equal(payload.v, 2);
    assert.equal(payload.a, undefined);
    assert.equal(typeof payload.t, 'string');
    await page.getByRole('button', { name: 'Pair by address' }).click();
    await page.getByText('Enter this pairing code:').waitFor();
    assert.equal(await page.getByRole('img', { name: 'Pairing QR code' }).count(), 0);
    process.stdout.write('Decoded the Settings QR after restart and reached typed address pairing\n');
  } finally {
    await browser?.close();
    lines.close();
    daemon.kill();
    assert.deepEqual(await daemonExit, [0, null]);
  }
}
