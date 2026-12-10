import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const run = process.argv[2];
const fixture = JSON.parse(readFileSync(`${run}/browser.json`, 'utf8'));
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ executablePath: process.env.VERIFY_BROWSER });
const result = { phase: fixture.phase };
const wait = async (read, label, ms = 15_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await read()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(label);
};

async function resumeOn(surface, storageState) {
  const outcome = {};
  result[surface] = outcome;
  const context = await browser.newContext({
    storageState,
    viewport: { width: 1280, height: 1000 },
    permissions: ['microphone'],
    locale: 'en-US',
  });
  await context.addInitScript(() => {
    window.capturedBytes = 0;
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (this.name === 'captures' && value?.pcm) window.capturedBytes += value.pcm.byteLength;
      return put.call(this, value, key);
    };
    navigator.mediaDevices.getUserMedia = async () => {
      const audio = new AudioContext();
      const tone = audio.createOscillator();
      const gain = audio.createGain();
      const output = audio.createMediaStreamDestination();
      gain.gain.value = 0.3;
      tone.connect(gain).connect(output);
      tone.start();
      return output.stream;
    };
  });
  let gateway;
  let sockets = 0;
  const requests = [];
  await context.routeWebSocket('**/ws', (socket) => {
    gateway = socket;
    sockets += 1;
    const upstream = socket.connectToServer();
    socket.onMessage((data) => {
      if (typeof data === 'string') {
        const method = /"method":"(voice\.[a-z.]+)"/.exec(data)?.[1];
        if (method) requests.push(method);
      }
      upstream.send(data);
    });
  });
  try {
    const page = await context.newPage();
    const call = async (path, data) => {
      const reply = await page.request.fetch(
        `${fixture.asr}/${path}`,
        data ? { method: 'POST', data } : {}
      );
      assert(reply.ok());
      return reply.json();
    };
    await call('mode', { streaming: true });
    await page.goto(`${fixture.base}/${surface === 'neo' ? 'neo' : `session/${fixture.sessionIds[2]}`}`);
    const form =
      surface === 'neo'
        ? page.locator('form.neo-composer-input')
        : page
            .locator('form')
            .filter({ has: page.locator('textarea') })
            .or(page.locator('form').filter({ has: page.getByTestId('voice-recording-panel') }));
    await form.locator('textarea').waitFor();
    await call('arm', { id: `live-resume-${surface}`, text: 'Spoken across a dropped link' });
    await form.getByRole('button', { name: 'Start voice input', exact: true }).click();
    const interim = form.getByTestId('voice-interim-text');
    await interim.waitFor({ state: 'attached' });
    await wait(async () => (await interim.textContent())?.includes('Interim'), 'Live text must arrive');
    await page.waitForTimeout(1_500);
    await page.screenshot({ path: `${run}/evidence/${surface}-live-text.png` });
    outcome.liveText = await interim.evaluate((node) => {
      const box = node.getBoundingClientRect();
      return { width: box.width, height: box.height, text: node.innerText };
    });
    outcome.bytesBeforeDrop = (await call('stats')).bytes;

    await gateway.close({ code: 1012, reason: 'Synthetic network outage' });
    await wait(async () => sockets === 2, 'The app must reconnect');
    await wait(
      async () => requests.includes('voice.stream.resume'),
      'The app must resume the daemon stream'
    );
    const resumedBytes = (await call('stats')).bytes;
    await wait(
      async () => (await call('stats')).bytes > resumedBytes + 16_000,
      'Audio must keep streaming after the resume'
    );
    outcome.liveTextAfterResume = await interim.isVisible();
    await page.screenshot({ path: `${run}/evidence/${surface}-live-text-resumed.png` });

    await form
      .getByRole('button', {
        name:
          surface === 'neo'
            ? 'Stop recording and keep the text as a draft'
            : 'Stop recording and transcribe',
        exact: true,
      })
      .click();
    await wait(async () => (await call('stats')).held, 'Stop must finish the live stream');
    outcome.asr = await call('stats');
    await call('release');
    await wait(
      async () => (await form.locator('textarea').inputValue()).includes('Spoken across'),
      'The streamed text must land in the draft'
    );
    outcome.draft = await form.locator('textarea').inputValue();
    outcome.requests = [...new Set(requests)];
    outcome.capturedBytes = await page.evaluate(() => window.capturedBytes);
    outcome.pass =
      outcome.bytesBeforeDrop > 0 &&
      outcome.liveText.width > 0 &&
      outcome.liveTextAfterResume &&
      outcome.asr.route === 'streaming' &&
      outcome.asr.received === 1 &&
      outcome.asr.bytes === outcome.capturedBytes &&
      !requests.includes('voice.transcribe') &&
      outcome.draft === 'Spoken across a dropped link';
    assert(
      outcome.pass,
      `A dropped link must resume the ${surface} live stream without losing or repeating audio`
    );
  } finally {
    await context.close();
  }
}

try {
  const pairing = await browser.newContext();
  const paired = await pairing.request.post(`${fixture.base}/pair`, {
    headers: { origin: fixture.base },
    data: { code: fixture.code, name: 'Synthetic voice browser' },
  });
  assert.equal(paired.status(), 200);
  const storageState = await pairing.storageState();
  await pairing.close();
  await resumeOn('neo', storageState);
  await resumeOn('session', storageState);
} catch (error) {
  result.error = String(error);
  throw error;
} finally {
  writeFileSync(`${run}/evidence/live-resume.json`, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
  await browser.close();
}
