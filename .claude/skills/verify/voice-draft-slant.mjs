import assert from 'node:assert/strict';

export function installSyntheticPcm() {
  delete window.AudioEncoder;
  Object.defineProperty(navigator, 'mediaDevices', {
    value: { getUserMedia: async () => ({ getTracks: () => [] }) },
  });
  window.AudioContext = class {
    state = 'running';
    sampleRate = 16000;
    timer;

    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }

    createAnalyser() {
      return { getFloatTimeDomainData(samples) { samples.fill(0); } };
    }

    createScriptProcessor() {
      const samples = new Float32Array(800).fill(0.05);
      const node = {
        disconnect() {},
        connect: () => {
          this.timer = setInterval(() => {
            node.onaudioprocess?.({ inputBuffer: { getChannelData: () => samples } });
          }, 50);
        },
      };
      return node;
    }

    async close() {
      clearInterval(this.timer);
    }
  };
}

async function compareUpright(page, text, sample) {
  const clip = await text.evaluate((element, sample) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const offset = element.textContent.indexOf(sample);
    const end = offset + sample.length;
    if (offset < 0) throw new Error('Missing glyph sample');
    let position = 0;
    const range = document.createRange();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const next = position + node.length;
      if (position <= offset && offset < next) range.setStart(node, offset - position);
      if (position < end && end <= next) {
        range.setEnd(node, end - position);
        break;
      }
      position = next;
    }
    const { left, top, right, bottom } = range.getBoundingClientRect();
    return {
      x: Math.ceil(left),
      y: Math.floor(top),
      width: Math.floor(right) - Math.ceil(left),
      height: Math.ceil(bottom) - Math.floor(top),
    };
  }, sample);
  assert(clip.width > 0 && clip.height > 0);
  const rendered = await page.screenshot({ clip, animations: 'disabled' });
  const uprightStyle = await page.addStyleTag({
    content: '[data-voice-upright], [data-voice-upright] * { font-style: normal !important; transform: none !important; }',
  });
  await text.evaluate((element) => element.setAttribute('data-voice-upright', ''));
  try {
    const upright = await page.screenshot({ clip, animations: 'disabled' });
    return !rendered.equals(upright);
  } finally {
    await text.evaluate((element) => element.removeAttribute('data-voice-upright'));
    await uprightStyle.evaluate((style) => style.remove());
  }
}

export async function verifyVoiceDraftSlant(page, form, run, label) {
  const results = {};
  for (const kind of ['chinese', 'mixed']) {
    await form.getByRole('button', { name: 'Start voice input', exact: true }).click();
    await form.getByRole('button', { name: 'Cancel recording', exact: true }).waitFor().catch(async (error) => {
      await page.screenshot({ path: `${run}/evidence/${label}-no-recording.png` });
      throw error;
    });
    try {
      results[kind] = await sampleDraft(page, form, run, label, kind);
    } finally {
      await form.getByRole('button', { name: 'Cancel recording', exact: true }).click();
    }
  }
  console.log(JSON.stringify({ comparisons: 5, differsFromUpright: results }));
  assert.deepEqual(results, {
    chinese: { finalized: false, chinese: true },
    mixed: { finalized: false, chinese: true, english: true },
  });
}

async function sampleDraft(page, form, run, label, kind) {
  const final = form.getByTestId('voice-final-text');
  const draft = form.getByTestId('voice-draft-text');
  const finalized = '\u5df2\u5b8c\u6210';
  const chinese = '\u4e2d\u6587\u8349\u7a3f';
  const expected = kind === 'mixed' ? `${chinese}  English` : chinese;
  await form.getByText(expected, { exact: true }).waitFor();
  assert.equal(await final.textContent(), finalized);
  assert.equal(await draft.textContent(), expected);
  await page.evaluate(() => document.fonts.ready);
  await form.screenshot({ path: `${run}/evidence/${label}-${kind}.png`, animations: 'disabled' });
  const finalColor = await final.evaluate((element) => getComputedStyle(element).color);
  const draftColor = await draft.evaluate((element) => getComputedStyle(element).color);
  assert.notEqual(draftColor, finalColor);
  const results = {
    finalized: await compareUpright(page, final, finalized),
    chinese: await compareUpright(page, draft, chinese),
  };
  if (kind === 'mixed') results.english = await compareUpright(page, draft, 'English');
  return results;
}
