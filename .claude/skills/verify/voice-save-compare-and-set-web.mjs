import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const [port, evidence] = process.argv.slice(2);
assert(port && port !== '8399' && evidence && process.env.PAIR_CODE);
const { chromium } = createRequire(import.meta.url)('playwright');
const base = `http://127.0.0.1:${port}`;
const rpc = (op, body) =>
  execFileSync('bun', ['.claude/skills/verify/rpc.ts', op, JSON.stringify(body)], {
    env: process.env,
    encoding: 'utf8',
  });
const browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER });
try {
  const pairing = await browser.newContext();
  const response = await pairing.request.post(`${base}/pair`, {
    headers: { origin: base },
    data: { code: process.env.PAIR_CODE, name: 'Synthetic browser' },
  });
  assert.equal(response.status(), 200);
  const storageState = await pairing.storageState();
  await pairing.close();
  const context = await browser.newContext({ storageState });
  const page = await context.newPage();
  let holdPushes = false;
  let held = 0;
  const saves = [];
  const refusals = [];
  await page.routeWebSocket(/.*/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const text = String(message);
      if (text.includes('settings.global.update')) saves.push(JSON.parse(text));
      server.send(message);
    });
    server.onMessage((message) => {
      const text = String(message);
      if (text.includes('voice_changed_since_edit')) refusals.push(text);
      if (holdPushes && text.includes('"method":"state.settings"')) {
        held += 1;
        return;
      }
      ws.send(message);
    });
  });
  const settle = async (count) => {
    for (let i = 0; i < 100 && saves.length < count; i += 1) await page.waitForTimeout(100);
    await page.waitForTimeout(500);
  };
  const value = (label) => page.getByLabel(label, { exact: true }).inputValue();
  const shows = (label, expected) =>
    page.waitForFunction(
      ([name, want]) => document.querySelector(`[aria-label="${name}"]`)?.value === want,
      [label, expected],
      { timeout: 30000 }
    );
  await page.goto(`${base}/settings?tab=voice`);
  await page.waitForFunction(
    () => document.querySelector('[aria-label="Transcription model"]')?.value === 'whisper-1',
    null,
    { timeout: 30000 }
  );

  holdPushes = true;
  rpc('rpc:settings.global.update', {
    updates: {
      voice: {
        enabled: true,
        endpoint: 'https://api.openai.com/v1/audio/transcriptions',
        model: 'preset-model',
        streamEndpoint: 'wss://api.deepgram.com/v1/listen',
        speech: { provider: 'openai', endpoint: 'https://api.openai.com/v1/audio/speech', model: 'preset-speech' },
      },
    },
  });
  await page.waitForTimeout(500);
  assert(held > 0, 'the settings push for the other writer was not seen');
  assert.equal(await value('Transcription model'), 'whisper-1', 'the form already saw the newer voice');

  await page.getByLabel('Spoken replies voice', { exact: true }).fill('nova');
  await page.getByLabel('Spoken replies voice', { exact: true }).blur();
  await page.waitForFunction(() => document.querySelector('[aria-label="Spoken replies voice"]')?.disabled === false);
  await settle(2);
  assert.equal(saves.length, 2, `expected a refused save and its retry, saw ${saves.length}`);
  assert.equal(refusals.length, 1);
  assert.equal(saves[0].data.voiceBaseline.model, 'whisper-1');
  assert.equal(saves[1].data.voiceBaseline.model, 'preset-model');

  holdPushes = false;
  await page.reload();
  await page.getByLabel('Spoken replies voice', { exact: true }).waitFor({ timeout: 30000 });
  await shows('Transcription model', 'preset-model');
  await shows('Spoken replies model', 'preset-speech');
  await shows('Spoken replies voice', 'nova');
  assert.equal(await page.getByText('Key saved. Enter a new key to replace it.').count(), 1);

  saves.length = 0;
  await page.waitForTimeout(2000);
  await page.getByLabel('Transcription model', { exact: true }).fill('whisper-2');
  await page.getByLabel('Transcription model', { exact: true }).blur();
  await settle(1);
  assert.equal(saves.length, 1, 'a save from a fresh form must land first time');
  assert.equal(refusals.length, 1);
  await page.reload();
  await page.getByLabel('Transcription model', { exact: true }).waitFor({ timeout: 30000 });
  await shows('Transcription model', 'whisper-2');
  await shows('Spoken replies voice', 'nova');
  await page.screenshot({ path: `${evidence}/voice-save-compare-and-set.png`, fullPage: true, animations: 'disabled' });
  await context.close();
  console.log(
    JSON.stringify({ staleSaveRefused: true, editReapplied: true, otherWriterKept: true, legacyKeyKept: true, freshSaveLandsOnce: true })
  );
} finally {
  await browser.close();
}
