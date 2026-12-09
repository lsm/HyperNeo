import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const run = process.argv[2];
const fixture = JSON.parse(readFileSync(`${run}/browser.json`, 'utf8'));
const { chromium } = createRequire(import.meta.url)('playwright');
const launched = chromium.launch({
  executablePath: process.env.VERIFY_BROWSER,
  handleSIGTERM: false,
  args: ['--autoplay-policy=no-user-gesture-required'],
});
const results = {};

async function finish() {
  try {
    writeFileSync(`${run}/evidence/capture-readiness.json`, JSON.stringify(results, null, 2));
    console.log(JSON.stringify(results));
  } finally {
    await (await launched).close();
  }
}

process.once('SIGTERM', () => {
  void finish().finally(() => process.exit(143));
});

try {
  const browser = await launched;
  const pairing = await browser.newContext();
  const response = await pairing.request.post(`${fixture.base}/pair`, {
    headers: { origin: fixture.base },
    data: { code: fixture.code, name: 'Synthetic voice browser' },
  });
  assert.equal(response.status(), 200);
  const storageState = await pairing.storageState();
  await pairing.close();

  const cases = [
    { surface: 'neo', hasTouch: false, streaming: false },
    { surface: 'neo', hasTouch: true, streaming: true },
    { surface: 'neo', hasTouch: true, streaming: false, send: true },
    { surface: 'session', hasTouch: false, streaming: false },
    { surface: 'session', hasTouch: true, streaming: false },
    { surface: 'neo', hasTouch: false, streaming: true, offline: true },
    { surface: 'session', hasTouch: false, streaming: false, offline: true },
    { surface: 'neo', hasTouch: true, streaming: false, sendDraft: true },
  ];
  for (const { surface, hasTouch, streaming, send, offline, sendDraft } of cases) {
    const name = `${surface}-${hasTouch ? 'touch' : 'desktop'}${send ? '-send' : offline ? '-offline' : sendDraft ? '-stop-send' : ''}`;
    const result = (results[name] = {});
    const context = await browser.newContext({
      storageState,
      hasTouch,
      isMobile: hasTouch,
      viewport: hasTouch ? { width: 390, height: 844 } : { width: 1280, height: 1000 },
      permissions: ['microphone'],
      locale: 'en-US',
    });
    await context.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = async () => {
        const audio = new AudioContext();
        const tone = audio.createOscillator();
        const output = audio.createMediaStreamDestination();
        tone.connect(output);
        tone.start();
        const track = output.stream.getAudioTracks()[0];
        const stop = track.stop.bind(track);
        track.stop = () => {
          stop();
          void audio.close();
        };
        return output.stream;
      };
      const connect = MediaStreamAudioSourceNode.prototype.connect;
      const heldConnections = [];
      window.discardCapture = () => {
        heldConnections.length = 0;
        delete window.releaseCapture;
      };
      MediaStreamAudioSourceNode.prototype.connect = function (...args) {
        heldConnections.push(() => connect.apply(this, args));
        window.releaseCapture = () => {
          for (const resume of heldConnections.splice(0)) resume();
          return performance.now();
        };
        return args[0];
      };
    });
    let gateway;
    let disconnect = false;
    const voiceRequests = [];
    await context.routeWebSocket('**/ws', (socket) => {
      if (disconnect) {
        socket.close({ code: 1012, reason: 'Synthetic network outage' });
        return;
      }
      gateway = socket;
      const upstream = socket.connectToServer();
      socket.onMessage((data) => {
        if (typeof data === 'string' && /voice\.(stream|transcribe)/.test(data)) voiceRequests.push(data);
        upstream.send(data);
      });
    });
    const page = await context.newPage();
    const call = async (path, data) => {
      const reply = await page.request.fetch(
        `${fixture.asr}/${path}`,
        data ? { method: 'POST', data } : {}
      );
      assert(reply.ok());
      return reply.json();
    };
    const press = (button) => (hasTouch ? button.tap() : button.click());
    try {
      await call('mode', { streaming });
      const sessionId = fixture.sessionIds[offline ? 2 : hasTouch ? 1 : 0];
      await page.goto(`${fixture.base}/${surface === 'neo' ? 'neo' : `session/${sessionId}`}`);
      assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), hasTouch);
      const form = surface === 'neo'
        ? page.locator('form.neo-composer-input')
        : page.locator('form').filter({ has: page.locator('textarea') }).or(
            page.locator('form').filter({ has: page.getByTestId('voice-recording-panel') })
          );
      const start = form.getByRole('button', { name: 'Start voice input', exact: true });
      const cancel = form.getByRole('button', { name: 'Cancel microphone startup', exact: true });
      const stop = form.getByRole('button', {
        name: surface === 'neo'
          ? 'Stop recording and keep the text as a draft'
          : 'Stop recording and transcribe',
        exact: true,
      });
      const bars = form.getByTestId('voice-bars');
      const draft = form.locator('textarea');
      const initialDraft = offline ? '' : 'Typed first';
      if (surface === 'session') {
        await page.waitForFunction((text) =>
          [...document.querySelectorAll('form textarea')].some((field) => field.value === text),
          initialDraft
        );
      } else {
        await draft.fill(initialDraft);
      }
      const spoken = offline ? 'Recovered offline recording' : 'Spoken after startup';
      await call('arm', { id: name, text: spoken });
      const mic = await start.boundingBox();
      assert(mic);
      if (offline) {
        assert(gateway);
        disconnect = true;
        await context.setOffline(true);
        await gateway.close({ code: 1012, reason: 'Synthetic network outage' });
        await page.waitForFunction(() => !navigator.onLine);
      }
      await press(start);
      await page.waitForFunction(() => typeof window.releaseCapture === 'function');
      await page.waitForTimeout(500);
      await page.screenshot({ path: `${run}/evidence/${name}-starting.png` });
      assert.equal(await bars.count(), 0, 'Waveform must stay hidden without microphone samples');
      assert.equal(await stop.count(), 0);
      assert.equal(await cancel.getAttribute('aria-busy'), 'true');
      const spinner = await cancel.boundingBox();
      assert(spinner && Math.abs(spinner.x - mic.x) < 1, 'Spinner must stay in the mic position');
      assert.equal(await form.getByText('Recording. Stop to transcribe.').count(), 0);
      await press(cancel);
      await start.waitFor();
      assert.equal((await call('stats')).received, 0);
      assert.equal(await draft.inputValue(), initialDraft);
      await page.evaluate(() => window.discardCapture());

      await press(start);
      await page.waitForFunction(() => typeof window.releaseCapture === 'function');
      const releasedAt = await page.evaluate(() => window.releaseCapture());
      const visibleAt = await page.waitForFunction(
        () => document.querySelector('[data-testid="voice-bars"]') && performance.now()
      );
      result.delayMs = (await visibleAt.jsonValue()) - releasedAt;
      assert(result.delayMs >= 200, 'Waveform must give the microphone time to stabilize');
      await page.waitForFunction(() =>
        [...document.querySelectorAll('[data-testid="voice-bars"] > div')].some(
          (bar) => Number(bar.style.transform.slice(7, -1)) > 0.1
        )
      );
      await page.screenshot({ path: `${run}/evidence/${name}-recording.png` });
      const live = surface === 'neo' && streaming && !offline;
      const audioRequests = voiceRequests.filter((data) =>
        surface === 'session' || /voice\.transcribe|voice\.stream\.(chunk|stop)/.test(data)
      );
      assert.equal(
        audioRequests.length > 0,
        live,
        live ? 'Neo must stream live audio while recording' : 'Capture must upload no audio before stop'
      );
      if (offline) {
        await press(stop);
        assert.equal(await bars.count(), 0, 'Stop must remove the offline waveform');
        await page.getByText(/recording saved.*(reconnected|reconnect)/i).waitFor();
        assert.equal((await call('stats')).received, 0, 'Offline stop must keep audio locally');
        disconnect = false;
        await context.setOffline(false);
      }
      const cdp = await context.newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 400,
        downloadThroughput: 50_000,
        uploadThroughput: 50_000,
      });
      const finish = send
        ? form.getByRole('button', { name: 'Stop recording and send the message', exact: true })
        : stop;
      if (!offline) await press(finish);
      const deadline = Date.now() + 12_000;
      do {
        result.asr = await call('stats');
        if (result.asr.held) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      } while (Date.now() < deadline);
      assert(result.asr.held, 'Stopping must submit captured audio for transcription');
      assert.equal(result.asr.route, live ? 'streaming' : 'batch');
      assert(result.asr.bytes >= 8_044, 'ASR must receive captured audio');
      await page.screenshot({ path: `${run}/evidence/${name}-transcribing.png` });
      const locked = form.getByRole('button', { name: 'Transcribing', exact: true });
      result.micLocked = (await start.count()) === 0 && (await locked.isDisabled());
      result.waveformVisible = (await form.getByTestId('voice-recording-panel').count()) !== 0;
      assert.equal(
        result.micLocked,
        !offline,
        offline
          ? 'A saved recording resent in the background must leave the mic free'
          : 'The mic must stay locked while its transcription is held'
      );
      assert(!result.waveformVisible, 'Stop must remove the waveform');
      const before = await call('observed');
      if (sendDraft) {
        await page.evaluate(() => {
          const remove = IDBObjectStore.prototype.delete;
          const complete = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete');
          const held = new WeakSet();
          IDBObjectStore.prototype.delete = function (key) {
            if (this.transaction.db.name === 'hyperneo-voice-audio') held.add(this.transaction);
            return remove.call(this, key);
          };
          Object.defineProperty(IDBTransaction.prototype, 'oncomplete', {
            ...complete,
            set(handler) {
              const transaction = this;
              complete.set.call(this, function (event) {
                if (held.has(transaction)) {
                  window.finishVoiceCleanup = () => handler.call(transaction, event);
                } else {
                  handler.call(transaction, event);
                }
              });
            },
          });
        });
      }
      if (offline) {
        await call('release');
      } else {
        await page.evaluate(() => {
          window.discardCapture();
          window.requestAnimationFrame = (callback) => setTimeout(() => callback(performance.now()), 50);
          window.cancelAnimationFrame = clearTimeout;
        });
        await call('release');
        await start.waitFor();
        await press(start);
        await page.waitForFunction(() => typeof window.releaseCapture === 'function');
        await page.evaluate(() => window.releaseCapture());
        await bars.waitFor();
        await page.waitForTimeout(650);
        const cadence = await bars.locator('div').evaluateAll((columns) => ({
          available: columns.length,
          painted: columns.filter((column) => Number(column.style.transform.slice(7, -1)) > 0.1).length,
        }));
        result.cadence = cadence;
        assert(cadence.available >= 18);
        assert(
          cadence.painted >= Math.min(25, cadence.available),
          'Waveform must advance by elapsed time at 20 frames per second'
        );
        await page.screenshot({ path: `${run}/evidence/${name}-recording-again.png` });
        assert(await bars.isVisible(), 'The new recording must keep running');
        await press(form.getByRole('button', { name: 'Cancel recording', exact: true }));
      }
      if (!send || sendDraft) {
        await page.waitForFunction(({ initialDraft, spoken }) =>
          [...document.querySelectorAll('form textarea')].some(
            (field) => field.value.includes(initialDraft) && field.value.includes(spoken)
          ), { initialDraft, spoken }
        );
        result.draft = await draft.inputValue();
      }
      if (sendDraft) {
        await page.waitForFunction(() => typeof window.finishVoiceCleanup === 'function');
        await press(form.getByRole('button', { name: 'Send message', exact: true }));
      }
      if (send || sendDraft) {
        const sendDeadline = Date.now() + 12_000;
        let seen;
        do {
          seen = await call('observed');
          if (seen.receipts.length > before.receipts.length) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        } while (Date.now() < sendDeadline);
        result.sends = seen.receipts.length - before.receipts.length;
        assert.equal(result.sends, 1);
        assert.equal(seen.durable.length - before.durable.length, 1);
        assert.match(JSON.stringify(seen.receipts.at(-1).input), /Spoken after startup/);
        if (sendDraft) await page.evaluate(() => window.finishVoiceCleanup());
      } else {
        result.sends = (await call('observed')).receipts.length - before.receipts.length;
        assert.equal(result.sends, 0);
      }
    } catch (error) {
      result.error = String(error);
      await page.screenshot({ path: `${run}/evidence/${name}-failure.png` });
      throw error;
    } finally {
      await context.close();
    }
  }
} finally {
  await finish();
}
