import assert from 'node:assert/strict';
import { copyFile, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export async function verifyPictureCards(page, { run, base, width }) {
  const { files } = JSON.parse(await readFile(join(run, 'evidence/live-publication.json'), 'utf8'));
  await copyFile(join(run, 'image-a.png'), files[0]);
  const reads = [];
  page.on('websocket', socket => socket.on('framesent', ({ payload }) => {
    const call = JSON.parse(String(payload));
    if (call.data?.name === 'file.reference.read') reads.push(call.data.input);
  }));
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
  const raster = page.getByRole('region', { name: 'File preview' }).getByRole('img', { name: 'Ocean.png' });
  const close = () => width >= 1120 ? page.getByRole('button', { name: 'Close Ocean.png', exact: true }).click() : page.getByRole('button', { name: 'Back', exact: true }).click();
  for (const changed of [false, true]) {
    if (changed) await copyFile(join(run, 'image-b.png'), files[0]);
    const start = reads.length;
    await open.click();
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
  await page.getByText("This file hasn't been created yet, or no longer exists.", {exact:true}).waitFor();
  console.log(`width=${width} thumbnails=5 columns=4 height=72 unchangedContentReads=0 changedContentReads=1 deniedAfterDelete=true`);
}
