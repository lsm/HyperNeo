import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { join } from 'node:path';

const [evidence, phase] = process.argv.slice(2);
const verify = '.claude/skills/verify';
const { chromium } = createRequire(import.meta.url)('playwright');
const run = mkdtempSync(join(process.env.TMPDIR, 'hyperneo-verify.'));
const freePort = () => new Promise((resolve, reject) => {
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close((error) => error ? reject(error) : resolve(port));
  });
});
const port = await freePort();
const mock = await freePort();
const origin = `http://127.0.0.1:${port}`;
const env = {
  ...process.env,
  VERIFY_PORT: String(port),
  VERIFY_MOCK_PORT: String(mock),
  VERIFY_RUN_OWNER: String(process.pid),
  VERIFY_NORMAL_PRIORITY: '1',
  HYPERNEO_DATA_DIR: join(run, 'data'),
};
const step = (command, args) => execFileSync(command, args, { env, encoding: 'utf8', timeout: 25000 });
const launch = () => console.log(step(verify + '/launch.sh', [String(port), run]).trim());
const stop = () => console.log(step(verify + '/stop.sh', [run]).trim());
let browser;
try {
  launch();
  console.log(step(verify + '/doctor.sh', [String(port), run]).trim());
  browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER });
  const page = await browser.newPage({ viewport: { width: 1150, height: 800 }, locale: 'en-US' });
  await page.addInitScript(() => { window.isTauri = true; });
  const { reply } = JSON.parse(step('bun', [verify + '/rpc.ts', 'device.pair.create', '{"kind":"human","name":"Reconnect browser"}']));
  const paired = await page.request.post(origin + '/pair', {
    headers: { origin },
    data: { code: reply.code, name: 'Reconnect browser' },
  });
  assert.equal(paired.status(), 200);
  await page.goto(origin + '/neo');
  assert(await page.locator('html.tauri-desktop').count());
  await page.getByText('Proposed work waits for your answer to its question.').waitFor({ timeout: 15000 });
  let loads = 0;
  page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) loads++; });
  const checkConnection = (expected) => page.waitForFunction(
    (value) => window.__messageHub?.isConnected() === value, expected, { timeout: 20000 }
  );
  stop();
  await checkConnection(false);
  await page.locator('.neo-drawer-toggle').click();
  await page.getByRole('button', { name: 'Refresh Neo', exact: true }).click();
  const transportError = page.getByRole('alert').filter({ hasText: 'Not connected to transport' });
  const reconnecting = page.getByRole('status').filter({ hasText: 'Reconnecting…' });
  await transportError.or(reconnecting).first().waitFor({ timeout: 10000 });
  const outage = { transportErrors: await transportError.count(), reconnecting: await reconnecting.count() };
  await page.screenshot({ path: join(evidence, phase + '-outage.png') });
  launch();
  console.log(step(verify + '/doctor.sh', [String(port), run]).trim());
  await checkConnection(true);
  const snapshot = await page.evaluate(() => window.__messageHub.request('operation.invoke', {
    name: 'neo.snapshot', input: { answers: false },
  }));
  assert(snapshot.ok && snapshot.sessionId);
  const stale = outage.transportErrors > 0;
  if (!stale)
    await page.getByText('Proposed work waits for your answer to its question.').waitFor({ timeout: 15000 });
  const restored = { connected: true, snapshot: true, pageReloads: loads, transportErrors: await transportError.count() };
  await page.screenshot({ path: join(evidence, phase + '-restored.png') });
  const result = { outage, restored };
  console.log(JSON.stringify(result));
  writeFileSync(join(evidence, phase + '.json'), JSON.stringify(result, null, 2) + '\n');
  assert.deepEqual(result, {
    outage: { transportErrors: 0, reconnecting: 1 },
    restored: { connected: true, snapshot: true, pageReloads: 0, transportErrors: 0 },
  });
} finally {
  await browser?.close();
  stop();
  copyFileSync(join(run, 'daemon.log'), join(evidence, phase + '-daemon.log'));
  rmSync(run, { recursive: true });
}
