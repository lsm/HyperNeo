import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const [port, out, run] = process.argv.slice(2);
assert(port && out && run, 'usage: neo-snapshot-burst.mjs <port> <evidence-dir> <run-dir>');
assert.notEqual(port, '8399');
const burst = Number(process.env.VERIFY_BURST ?? '10');
const env = `env -i HOME="${run}/home" PATH="${process.env.PATH}" NODE_ENV=test HYPERNEO_DATA_DIR="${run}/data" VERIFY_PORT=${port}`;
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({
  headless: true,
  ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
});
const base = `http://127.0.0.1:${port}`;
const pair = JSON.parse(
  execSync(
    `${env} bun .claude/skills/verify/rpc.ts device.pair.create '{"kind":"human","name":"Snapshot burst proof"}'`,
    { encoding: 'utf8' }
  )
).reply;
assert(pair.ok, JSON.stringify(pair));
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US' });
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === base ? route.continue() : route.abort()
  );
  const page = await context.newPage();
  await page.goto(`${base}/pair#${pair.code}`);
  await page.getByRole('button', { name: 'Pair this browser' }).click();
  await page.getByText('This browser is paired.').waitFor();
  const seen = { snapshots: 0, changed: 0 };
  page.on('websocket', (socket) => {
    socket.on('framesent', ({ payload }) => {
      try {
        const value = JSON.parse(String(payload));
        if (value.method === 'operation.invoke' && value.data?.name === 'neo.snapshot') seen.snapshots++;
      } catch {}
    });
    socket.on('framereceived', ({ payload }) => {
      try {
        if (JSON.parse(String(payload)).method === 'neo.changed') seen.changed++;
      } catch {}
    });
  });
  await page.goto(`${base}/neo`);
  await page.waitForTimeout(4000);
  const before = { ...seen };
  const fired = JSON.parse(
    execSync(`${env} bun .claude/skills/verify/neo-snapshot-burst-fire.ts ${burst}`, { encoding: 'utf8' })
  );
  await page.waitForTimeout(4000);
  const result = {
    burst: fired,
    changedEvents: seen.changed - before.changed,
    snapshotReads: seen.snapshots - before.snapshots,
  };
  await page.screenshot({ path: `${out}/neo-after-burst.png` });
  writeFileSync(`${out}/snapshot-burst.json`, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
  assert(result.changedEvents >= burst, `expected ${burst} neo.changed events, saw ${result.changedEvents}`);
  if (process.env.VERIFY_EXPECT_COALESCED === '1')
    assert(
      result.snapshotReads >= 1 && result.snapshotReads <= burst / 2,
      `expected 1 to ${burst / 2} snapshot reads, saw ${result.snapshotReads}`
    );
} finally {
  await browser.close();
}
