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
process.once('SIGTERM', () => void browser.close().finally(() => process.exit(143)));
const evidence = {};
try {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    permissions: ['microphone'],
    locale: 'en-US',
  });
  const page = await context.newPage();
  const asr = async (path, data) => {
    const response = await page.request.fetch(
      `${fixture.asr}/${path}`,
      data ? { method: 'POST', data } : {}
    );
    assert(response.ok());
    return response.json();
  };
  const until = async (read, label) => {
    const deadline = Date.now() + 12_000;
    while (!(await read())) {
      assert(Date.now() < deadline, label);
      await page.waitForTimeout(25);
    }
  };
  const shot = async (name) => {
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${run}/evidence/${name}.png` });
  };
  const paired = await context.request.post(`${fixture.base}/pair`, {
    headers: { origin: fixture.base },
    data: { code: fixture.code, name: 'Synthetic voice browser' },
  });
  assert.equal(paired.status(), 200);
  await page.goto(`${fixture.base}/neo`);
  const form = page.locator('form.neo-composer-input');
  const pending = page.locator('[data-pending-ask]');
  const speak = async (id, text) => {
    await asr('arm', { id, text });
    await form.getByRole('button', { name: 'Start voice input', exact: true }).click();
    const send = form.getByRole('button', { name: 'Stop recording and send the message' });
    await send.waitFor();
    await page.waitForTimeout(600);
    const pressed = Date.now();
    await send.click();
    return pressed;
  };
  const rowAfter = async (pressed) => {
    await pending.waitFor({ timeout: 1_500 }).catch(() => {});
    return (await pending.count()) ? Date.now() - pressed : null;
  };
  await form.locator('textarea').waitFor();

  await form.locator('textarea').fill('A typed message');
  const typedAt = Date.now();
  await form.locator('button[type=submit]').click();
  await page.getByText('A typed message', { exact: true }).last().waitFor();
  evidence.typedVisibleMs = Date.now() - typedAt;
  await until(async () => (await asr('observed')).durable.length === 1, 'Typed message is stored');

  const spoken = 'A spoken message for Neo';
  const pressed = await speak('send', spoken);
  evidence.spokenVisibleMs = await rowAfter(pressed);
  await until(async () => (await asr('stats')).held, 'Recognizer must hold the final words');
  await shot('1-transcribing');
  writeFileSync(`${run}/evidence/send-row.json`, JSON.stringify(evidence, null, 2));
  assert(evidence.spokenVisibleMs !== null, 'The spoken message must show before its words arrive');
  assert.match(await pending.innerText(), /Transcribing…/);
  assert.equal((await asr('observed')).receipts.length, 1);
  const id = await pending.getAttribute('data-pending-ask');
  await asr('release');
  await page.getByText(spoken, { exact: true }).waitFor();
  await until(async () => (await asr('observed')).durable.length === 2, 'Spoken message is stored');
  await until(async () => (await pending.count()) === 0, 'The stored message replaces the row');
  assert.equal((await asr('observed')).receipts[1].input.requestId, id);
  assert.equal(await page.getByText(spoken, { exact: true }).count(), 1);
  await shot('2-sent');

  await speak('cancel', 'Never sent');
  await pending.waitFor();
  await form.getByRole('button', { name: 'Cancel transcription' }).click();
  await until(async () => (await pending.count()) === 0, 'Cancel removes the message');
  await asr('release');

  await page
    .locator(`[data-message-ref="${fixture.publicationId}"]`)
    .getByRole('button', { name: 'Reply to Neo’s message' })
    .click();
  await speak('refuse', 'Refused by the fixture');
  await pending.waitFor();
  await until(async () => (await asr('stats')).held, 'Recognizer must hold the refused words');
  await asr('release');
  await pending.getByRole('img', { name: /^Not sent/ }).waitFor();
  assert.match(await pending.innerText(), /Refused by the fixture/);
  await shot('3-failed');
  await page.getByRole('button', { name: 'Delete voice recording' }).click();
  await until(async () => (await pending.count()) === 0, 'Deleting the recording removes the row');
  evidence.pass = true;
} catch (error) {
  evidence.failure = String(error);
  throw error;
} finally {
  writeFileSync(`${run}/evidence/send-row.json`, JSON.stringify(evidence, null, 2));
  await browser.close();
}
