import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const run = process.argv[2];
const fixture = JSON.parse(readFileSync(`${run}/browser.json`, 'utf8'));
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.VERIFY_BROWSER,
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    `--use-file-for-fake-audio-capture=${run}/tone.wav`,
  ],
});
const context = await browser.newContext({
  viewport: { width: 1280, height: 1000 },
  permissions: ['microphone'],
  locale: 'en-US',
});
const page = await context.newPage();
const call = async (path, data) => {
  const response = await page.request.fetch(
    `${fixture.asr}/${path}`,
    data ? { method: 'POST', data } : {}
  );
  assert(response.ok());
  return response.json();
};
const wait = async (read, label, ms = 12000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await read()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(label);
};
const stored = () =>
  page.evaluate(
    () =>
      new Promise((resolve) => {
        const open = indexedDB.open('hyperneo-voice-audio');
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains('captures')) {
            db.close();
            resolve({ captures: [], records: [] });
            return;
          }
          const tx = db.transaction(['captures', 'records'], 'readonly');
          const captures = tx.objectStore('captures').getAll();
          const records = tx.objectStore('records').getAll();
          tx.oncomplete = () => {
            db.close();
            resolve({
              captures: captures.result.map((block) => [block.captureId, block.pcm.byteLength]),
              records: records.result.map((record) => record.id),
            });
          };
        };
      })
  );
const result = { phase: fixture.phase };
try {
  const paired = await context.request.post(`${fixture.base}/pair`, {
    headers: { origin: fixture.base },
    data: { code: fixture.code, name: 'Synthetic voice browser' },
  });
  assert.equal(paired.status(), 200);
  await page.goto(`${fixture.base}/neo`);
  const form = page.locator('form.neo-composer-input');
  await form.locator('textarea').waitFor();
  await call('arm', { id: 'capture-reload', text: 'Spoken before the reload' });
  await form.getByRole('button', { name: 'Start voice input', exact: true }).click();
  const stop = form.getByRole('button', {
    name: 'Stop recording and keep the text as a draft',
    exact: true,
  });
  await stop.waitFor();
  await page.waitForTimeout(2000);
  const during = await stored();
  result.blocksWhileRecording = during.captures.length;
  result.bytesWhileRecording = during.captures.reduce((total, [, bytes]) => total + bytes, 0);
  await page.screenshot({ path: `${run}/evidence/capture-recording.png` });
  await page.reload();
  await form.locator('textarea').waitFor();
  await page.waitForTimeout(1000);
  const fresh = await stored();
  result.blocksAfterFirstReload = fresh.captures.length;
  result.recordsAfterFirstReload = fresh.records.length;
  result.asrBeforeAbandoned = (await call('stats')).received;
  await page.waitForTimeout(31_000);
  await page.reload();
  await form.locator('textarea').waitFor();
  await wait(async () => (await call('stats')).held, 'The recovered clip must be transcribed');
  result.asr = await call('stats');
  await call('release');
  await wait(
    async () => (await stored()).records.length === 0,
    'The recovered recording must leave the outbox once delivered'
  );
  const after = await stored();
  result.blocksAfterRecovery = after.captures.length;
  result.draft = await form.locator('textarea').inputValue();
  await page.screenshot({ path: `${run}/evidence/capture-recovered.png` });
  result.pass =
    result.blocksWhileRecording >= 4 &&
    result.bytesWhileRecording >= 32_000 * 1.5 &&
    result.blocksAfterFirstReload === result.blocksWhileRecording &&
    result.recordsAfterFirstReload === 0 &&
    result.asrBeforeAbandoned === 0 &&
    result.asr.route === 'batch' &&
    result.asr.received === 1 &&
    result.asr.bytes >= result.bytesWhileRecording &&
    result.blocksAfterRecovery === 0;
  assert(result.pass, 'A capture cut off by a reload must be recovered and transcribed');
} catch (error) {
  result.error = String(error);
  await page.screenshot({ path: `${run}/evidence/failure.png` });
  throw error;
} finally {
  writeFileSync(`${run}/evidence/capture-reload.json`, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
  await browser.close();
}
