import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { installSyntheticPcm, verifyVoiceDraftSlant } from './voice-draft-slant.mjs';
const [port, run, label] = process.argv.slice(2);
assert(port && run && label && !['8399', '8499'].includes(port));
const base = `http://127.0.0.1:${port}`;
const cjkDraft = process.env.VERIFY_ASR_SCENARIO === '--cjk-draft';
const engine = process.env.VERIFY_ENGINE || 'chromium';
assert(engine === 'chromium' || (cjkDraft && engine === 'webkit'));
const browserType = createRequire(import.meta.url)(process.env.VERIFY_PLAYWRIGHT || 'playwright')[engine];
const browser = await browserType.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER,
  args: engine === 'webkit' ? [] : ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--disable-renderer-backgrounding', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows'] });
try {
  const made = JSON.parse(execFileSync('bun', ['.claude/skills/verify/rpc.ts', 'device.pair.create', '{"kind":"human"}'], { encoding: 'utf8' })).reply;
  const pairing = await browser.newContext();
  assert.equal((await pairing.request.post(`${base}/pair`, { headers: { origin: base }, data: { code: made.code, name: 'Synthetic pace browser' } })).status(), 200);
  const storageState = await pairing.storageState();
  await pairing.close();
  const context = await browser.newContext({ storageState, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, permissions: cjkDraft ? [] : ['microphone'],
    reducedMotion: cjkDraft || process.env.VERIFY_REDUCED_MOTION === '1' ? 'reduce' : 'no-preference' });
  await context.addInitScript(theme => localStorage.setItem('theme', theme), process.env.VERIFY_THEME || 'light');
  if (!cjkDraft && process.env.VERIFY_SYNTHETIC_MIC === '1')
    await context.addInitScript(() => {
      delete window.AudioEncoder;
      navigator.mediaDevices.getUserMedia = async () => {
        const audio = new AudioContext();
        const tone = audio.createOscillator();
        const out = audio.createMediaStreamDestination();
        tone.connect(out);
        tone.start();
        return out.stream;
      };
    });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (error) => console.error(String(error)));
  await page.goto(`${base}/neo`);
  const form = page.locator('form.neo-composer-input');
  await page.getByRole('textbox', { name: 'Message Neo', exact: true }).click();
  if (cjkDraft) {
    await page.evaluate(installSyntheticPcm);
    await verifyVoiceDraftSlant(page, form, run, label);
  } else await verifyVoicePace(page, form);
  await context.close();
} finally {
  await browser.close();
}

async function verifyVoicePace(page, form) {
  await form.getByRole('button', { name: 'Start voice input', exact: true }).click();
  await form.getByRole('button', { name: 'Cancel recording', exact: true }).focus();
  await form.getByTestId('voice-interim-text').waitFor().catch(async (error) => {
    await page.screenshot({ path: `${run}/evidence/${label}-no-interim.png` });
    throw error;
  });
  const observations = await page.evaluate(() => new Promise(resolve => {
    const out = []; const start = performance.now();
    const tick = () => {
      const root = document.querySelector('[data-testid=voice-interim-text]');
      const final = document.querySelector('[data-testid=voice-final-text]');
      const draft = document.querySelector('[data-testid=voice-draft-text]');
      const t = performance.now() - start;
      out.push({ t, text: root?.textContent, pending: document.querySelector('[data-testid=voice-interim-pending]')?.textContent ?? '',
        fade: [...document.querySelectorAll('[data-testid=voice-interim-fresh]')].map(char => ({ text: char.textContent, opacity: Number(getComputedStyle(char).opacity) })),
        final: final?.textContent ?? '', draft: draft?.textContent ?? '',
        finalStyle: final ? { color: getComputedStyle(final).color, font: getComputedStyle(final).fontStyle } : null,
        draftStyle: draft ? { color: getComputedStyle(draft).color, font: getComputedStyle(draft).fontStyle } : null });
      if (t < 5200) requestAnimationFrame(tick); else resolve(out);
    }; tick();
  }));
  await form.screenshot({ path: `${run}/evidence/${label}.png` });
  writeFileSync(`${run}/evidence/${label}.json`, JSON.stringify(observations));
  const revised = observations.find(row => row.text === 'heLlo strange');
  const last = observations.at(-1);
  console.log(JSON.stringify({ frames: observations.length, revised, last }));
  await form.getByRole('button', { name: 'Cancel recording', exact: true }).click();
  if (process.env.VERIFY_ASR_SCENARIO === '--fade-correction') {
    assert(observations.some(row => row.text === 'abc' && row.fade.some(char => char.opacity > 0 && char.opacity < 1)), 'correction overlaps earlier fades');
    assert(observations.some(row => row.text === 'abX' && row.fade.some(char => char.text === 'b' && char.opacity > 0 && char.opacity < 1)), 'earlier fade must continue rather than jumping to full opacity');
    assert.equal(last.text, 'abX');
    assert.equal(last.pending, '');
    assert.equal(last.fade.length, 0, 'earlier characters must finish fading after correction');
  } else {
  assert(observations.some(row => row.text === 'hello strange' && row.pending === ''), 'initial thirteen characters settle');
  assert.equal(revised?.pending, '', 'correction must not replay shown characters');
  assert.equal(last.final, 'heLlo');
  assert.equal(last.draft, ' strange');
  assert.equal(last.finalStyle.font, 'normal');
  assert.equal(last.draftStyle.font, 'italic');
  assert.notEqual(last.finalStyle.color, last.draftStyle.color);
  }
}
