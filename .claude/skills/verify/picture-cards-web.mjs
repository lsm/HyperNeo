import assert from 'node:assert/strict';
import { copyFile, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export async function verifyPictureCards(page, { run, base, width }) {
  const { files } = JSON.parse(await readFile(join(run, 'evidence/live-publication.json'), 'utf8'));
  await copyFile(join(run, 'image-a.png'), files[0]);
  const reads = [];
  const active = new Set();
  let peak = 0;
  let holdCheck;
  let disconnect;
  await page.routeWebSocket('**/ws', socket => {
    const server = socket.connectToServer();
    disconnect = () => { server.close(); socket.close(); };
    socket.onMessage(raw => {
      const call = JSON.parse(String(raw));
      if (call.data?.name === 'file.reference.read') {
        const input = { ...call.data.input, reference: call.data.input.mediaId?.replace(/^ref:/, '') ?? call.data.input.reference };
        reads.push(input);
        if (input.maxBytes && files.includes(input.reference)) {
          active.add(call.id);
          peak = Math.max(peak, active.size);
        } else if (holdCheck && input.reference === files[0]) {
          holdCheck.resolve(() => server.send(raw));
          return;
        }
      }
      server.send(raw);
    });
    server.onMessage(async raw => {
      const reply = JSON.parse(String(raw));
      if (active.has(reply.requestId)) {
        await new Promise(resolve => setTimeout(resolve, 500));
        active.delete(reply.requestId);
      }
      socket.send(raw);
    });
  });
  await page.goto(base + '/neo');
  const list = page.getByRole('list', { name: 'Files in this message' }).filter({ hasText: 'Large.png' });
  await list.getByRole('button', {name: 'Open current file: Large.png'}).filter({hasText: '256 × 160'}).waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('li button img')].filter(img => img.complete && img.naturalWidth).length === 5);
  const positions = await list.locator('img').evaluateAll(images => images.map(img => {
    const { height, y } = img.getBoundingClientRect();
    return [height, y, getComputedStyle(img).objectFit];
  }));
  assert(positions.every(([height, , fit]) => height === 72 && fit === 'cover'));
  assert(positions.slice(0, 4).every(([, y]) => y === positions[0][1]));
  assert(positions[4][1] > positions[0][1]);
  assert.equal(reads.filter(call => call.maxBytes && call.reference === files.at(-1)).length, 0);
  await list.screenshot({ path: join(run, 'evidence', `picture-cards-${width}.png`) });
  const open = list.getByRole('button', { name: 'Open current file: Ocean.png' });
  const raster = page.getByRole('dialog').getByRole('img', { name: 'Ocean.png' });
  const dialog = page.getByRole('dialog');
  const close = () => page.keyboard.press('Escape');
  await list.getByRole('button', {name: 'Open current file: Large.png'}).click();
  await dialog.getByRole('img', {name:'Large.png'}).waitFor();
  await dialog.getByText('6 / 6').waitFor();
  assert(await dialog.getByRole('button',{name:'Next photo'}).isDisabled());
  await dialog.getByRole('button',{name:'Previous photo'}).click();
  await dialog.getByRole('img', {name:'Coast.png'}).waitFor();
  await dialog.getByText('5 / 6').waitFor();
  await page.screenshot({path:join(run,'evidence',`file-gallery-${width}.png`)});
  if (process.argv.includes('--more')) {
    await dialog.getByRole('button',{name:'More'}).click();
    await dialog.getByText(/\/Coast\.png$/).waitFor();
    await dialog.getByTitle('Copy').waitFor();
    await page.screenshot({path:join(run,'evidence',`file-gallery-more-${width}.png`)});
  }
  disconnect();
  await dialog.waitFor({state:'detached'});
  await list.getByRole('button', {name:'Open current file: Large.png'}).waitFor();
  await open.getByRole('img').waitFor();
  assert.equal(await dialog.count(), 0);
  let stable = true;
  for (const changed of [false, true]) {
    if (changed) await copyFile(join(run, 'image-b.png'), files[0]);
    const start = reads.length;
    if (!changed && width >= 1120) holdCheck = Promise.withResolvers();
    await open.click();
    if (holdCheck) {
      const resume = await holdCheck.promise;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      stable = await open.locator('img').count() === 1;
      holdCheck = undefined;
      resume();
    }
    await raster.and(page.locator('img[src]')).waitFor();
    const pixel = await raster.evaluate(async img => {
      await img.decode();
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.drawImage(img, 0, 0);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    });
    assert.deepEqual(pixel, changed ? [180,80,30,255] : [30,80,210,255]);
    const calls = reads.slice(start).filter(call => call.reference === files[0]);
    assert.equal(calls[0].maxBytes, 0);
    assert.equal(calls.filter(call => call.maxBytes > 0).length, Number(changed));
    await close();
  }
  await unlink(files[0]);
  await open.click();
  await dialog.getByText(/This file isn't there/).waitFor();
  assert.deepEqual({ bounded: peak <= 4, stable }, { bounded: true, stable: true }, `peakThumbnailReads=${peak} stableDuringRecheck=${stable}`);
  console.log(`width=${width} peakThumbnailReads=${peak} stableDuringRecheck=${stable} thumbnails=5 columns=4 height=72 unchangedContentReads=0 changedContentReads=1 deniedAfterDelete=true`);
}
