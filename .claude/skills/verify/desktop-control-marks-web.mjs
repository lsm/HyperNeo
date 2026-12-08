import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const [port, out, run, session] = process.argv.slice(2);
assert(
  port && out && run && session,
  'usage: desktop-control-marks-web.mjs <port> <evidence-dir> <run-dir> <session>'
);
assert.notEqual(port, '8399');
mkdirSync(out, { recursive: true });
const QUIET_MS = Number(process.env.VERIFY_QUIET_MS ?? 40000);
const rpc = (name, input) =>
  JSON.parse(
    execSync(
      `env -i HOME="${run}/home" PATH="${process.env.PATH}" NODE_ENV=test HYPERNEO_DATA_DIR="${run}/data" VERIFY_PORT=${port} bun .claude/skills/verify/rpc.ts ${name} '${JSON.stringify(input)}'`,
      { encoding: 'utf8' }
    )
  ).reply;
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({
  headless: true,
  ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
});
const base = `http://127.0.0.1:${port}`;
const reads = [];
const marks = [];
const frames = [];
const observed = { quietMs: QUIET_MS };
try {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    locale: 'en-US',
  });
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === base ? route.continue() : route.abort()
  );
  const page = await context.newPage();
  const started = Date.now();
  page.on('websocket', (socket) => {
    socket.on('framesent', ({ payload }) => {
      if (String(payload).includes('"desktop.status"')) reads.push(Date.now() - started);
    });
    socket.on('framereceived', ({ payload }) => {
      const text = String(payload);
      if (text.includes('desktop.changed')) marks.push(Date.now() - started);
      if (text.includes('"workers"')) frames.push(text.slice(0, 600));
    });
  });
  const pair = rpc('device.pair.create', { kind: 'human', name: 'Desktop marks proof' });
  assert(pair.ok, JSON.stringify(pair));
  await page.goto(`${base}/pair#${pair.code}`);
  await page.getByRole('button', { name: 'Pair this browser' }).click();
  await page.getByText('This browser is paired.').waitFor();
  await page.goto(`${base}/session/${session}`);
  await page.getByText('The agent can use the desktop').waitFor({ timeout: 30000 });
  await page.waitForTimeout(2000);
  observed.readsAfterLoad = reads.length;
  await page.waitForTimeout(QUIET_MS);
  observed.readsAfterQuiet = reads.length;
  await page.screenshot({ path: join(out, 'running.png') });
  observed.stop = rpc('desktop.stop', { worker: session });
  await page.getByText('The agent can use the desktop').waitFor({ state: 'hidden', timeout: 60000 });
  observed.readsAfterStop = reads.length;
  await page.screenshot({ path: join(out, 'stopped.png') });
} finally {
  observed.reads = reads;
  observed.marksReceived = marks;
  observed.statusReplies = frames;
  writeFileSync(join(out, 'observed.json'), `${JSON.stringify(observed, null, 2)}\n`);
  await browser.close();
}
console.log(JSON.stringify(observed));
const unprompted = reads.slice(1).filter((at) => !marks.some((mark) => mark <= at && at - mark < 1000));
assert.deepEqual(unprompted, [], 'desktop.status was read without a desktop.changed mark');
assert(observed.readsAfterStop > observed.readsAfterQuiet, 'no re-read after the stop');
