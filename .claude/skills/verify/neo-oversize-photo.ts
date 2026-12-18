process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { createWebSocketHandlers } from '../../../packages/daemon/src/routes/setup-websocket.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';

const run = resolve(process.argv[2]);
const evidence = join(run, 'evidence');
for (const path of ['workspace', 'bin', 'evidence']) mkdirSync(join(run, path), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

function noisePng(width: number, height: number): Buffer {
  const crc = (buffer: Buffer) => {
    let c = ~0;
    for (const byte of buffer) {
      c ^= byte;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return ~c >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'latin1');
    data.copy(out, 8);
    out.writeUInt32BE(crc(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const start = y * (width * 3 + 1);
    for (let x = 0; x < width * 3; x++) rows[start + 1 + x] = (x * 7 + y * 13 + ((x * y) % 97) * 3) & 255;
  }
  for (let i = 0; i < rows.length; i += 5) if (i % (width * 3 + 1) !== 0) rows[i] = (Math.random() * 256) | 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 1 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const app = await createDaemonApp({
  config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true, disableGoalProcessing: true },
  verbose: false,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')),
});
hub.registerTransport(transport);
let front: ReturnType<typeof Bun.serve> | undefined;
const result: Record<string, unknown> = { passed: false, syntheticOnly: true };
try {
  assert(app.spaceRuntimeService);
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  await transport.connect();
  await app.db.updateGlobalSettings({ language: 'en' });
  const root = 'neo:10000000-0000-4000-8000-000000009099';
  await app.db.createSession({ id: root, title: 'Oversize photo', workspacePath: join(run, 'workspace'), createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  new NeoRepository(app.db.getDatabase()).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const dist = resolve('packages/web/dist');
  assert(existsSync(join(dist, 'neo/index.html')));
  front = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request, server) {
      const refusal = await app.guardRequest(request);
      if (refusal) return refusal;
      const path = new URL(request.url).pathname;
      if (path === '/ws') {
        const device = await app.authenticateUpgrade(request, '127.0.0.1');
        if (!device) return new Response('Unauthorized', { status: 401 });
        if (server.upgrade(request, { data: { connectionSessionId: 'global', device } })) return;
        return new Response('Upgrade failed', { status: 500 });
      }
      const file = Bun.file(join(dist, path === '/neo' ? 'neo/index.html' : path));
      return (await file.exists()) ? new Response(file) : new Response('Not found', { status: 404 });
    },
    websocket: createWebSocketHandlers(app.transport, app.sessionManager),
  });
  const paired = await hub.request<{ ok: boolean; code: string }>('operation.invoke', { name: 'device.pair.create', input: { kind: 'human', name: 'Synthetic photo browser' } });
  assert(paired.ok);

  const png = noisePng(2600, 1800);
  assert(png.length > 3.75 * 1024 * 1024, `fixture must exceed the limit, got ${png.length}`);
  result.originalBytes = png.length;

  const { chromium } = createRequire(import.meta.url)('playwright');
  const browser = await chromium.launch({ headless: true, ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}) });
  try {
    const storageState = await pairMessageCopyBrowser(browser, { pairBase: `http://127.0.0.1:${app.server.port}`, pairCode: paired.code });
    const page = await browser.newPage({ storageState, viewport: { width: 1280, height: 874 } });
    await page.goto(`http://127.0.0.1:${front.port}/neo`);
    const input = page.locator('input[type=file]').first();
    await input.waitFor({ state: 'attached' });
    const attach = async (name: string, mimeType: string, buffer: Buffer) => {
      await input.setInputFiles({ name, mimeType, buffer });
    };
    const noReconnect = async () => {
      assert.equal(await page.getByText('Image must be under').count(), 0);
      assert.equal(await page.getByRole('button', { name: 'Reconnect' }).count(), 0);
      assert.equal(await page.getByRole('link', { name: /Settings/ }).count(), 0);
    };
    const pngChip = page.getByRole('button', { name: /^Remove screenshot\.png/ });
    await attach('screenshot.png', 'image/png', png);
    await pngChip.waitFor();
    result.pngChip = await pngChip.getAttribute('aria-label');
    await noReconnect();
    await page.screenshot({ path: join(evidence, 'shrunk-png-attached.png') });
    await pngChip.click();

    const jpegBase64 = await page.evaluate(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 2600;
      canvas.height = 1800;
      const context = canvas.getContext('2d')!;
      const data = context.createImageData(2600, 1800);
      for (let i = 0; i < data.data.length; i += 4) {
        data.data[i] = (Math.random() * 256) | 0;
        data.data[i + 1] = (Math.random() * 256) | 0;
        data.data[i + 2] = (Math.random() * 256) | 0;
        data.data[i + 3] = 255;
      }
      context.putImageData(data, 0, 0);
      const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', 0.95));
      const bytes = new Uint8Array(await blob!.arrayBuffer());
      let text = '';
      for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768));
      return btoa(text);
    });
    const jpeg = Buffer.from(jpegBase64, 'base64');
    assert(jpeg.length > 3.75 * 1024 * 1024, `jpeg fixture must exceed the limit, got ${jpeg.length}`);
    result.jpegOriginalBytes = jpeg.length;
    await attach('camera.jpg', 'image/jpeg', jpeg);
    const jpegChip = page.getByRole('button', { name: /^Remove camera\.jpg/ });
    await jpegChip.waitFor();
    result.jpegChip = await jpegChip.getAttribute('aria-label');
    await noReconnect();
    await page.screenshot({ path: join(evidence, 'shrunk-jpeg-attached.png') });
    await jpegChip.click();

    const broken = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(4 * 1024 * 1024, 7)]);
    await attach('broken.png', 'image/png', broken);
    const notice = page.getByText('broken.png is too large to send and could not be made smaller');
    await notice.waitFor();
    assert.equal(await page.getByRole('button', { name: /^Remove broken\.png/ }).count(), 0);
    await noReconnect();
    result.failureNotice = await notice.innerText();
    await page.screenshot({ path: join(evidence, 'failure-notice.png') });
    result.passed = true;
  } finally {
    await browser.close();
  }
} finally {
  front?.stop(true);
  await transport.close();
  await app.cleanup();
  writeFileSync(join(evidence, 'oversize-photo.json'), JSON.stringify(result, null, 2).replaceAll(run, '<synthetic-run>'));
}
console.log(JSON.stringify(result));
