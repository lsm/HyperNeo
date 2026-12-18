import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

const [port, directory] = process.argv.slice(2);
assert(port && directory, 'usage: session-photo-row.mjs <port> <run-dir>');
assert.notEqual(port, '8399');
const run = resolve(directory);
const env = { ...process.env, VERIFY_PORT: port };
const rpc = (name, input = {}) =>
  JSON.parse(execFileSync('bun', ['.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], { env, encoding: 'utf8', maxBuffer: 1 << 28 })).reply;
const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;

function noisePng(width, height) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.concat(Array.from({ length: height }, () => Buffer.concat([Buffer.from([0]), randomBytes(width * 3)])));
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(rows, { level: 0 })), chunk('IEND', Buffer.alloc(0))]);
}


const opened = rpc('neo.open');
assert(opened.ok);
const { sessionId } = opened;
const big = noisePng(1600, 1400).toString('base64');
const small = noisePng(96, 72).toString('base64');
const [userUuid, assistantUuid, resultUuid] = Array.from({ length: 3 }, () => crypto.randomUUID());
const row = (message, type) => `INSERT INTO sdk_messages(id,session_id,message_type,sdk_message,sdk_uuid,timestamp,send_status) VALUES(${quote(crypto.randomUUID())},${quote(sessionId)},'${type}',${quote(JSON.stringify(message))},${quote(message.uuid)},datetime('now'),'consumed');\n`;
const image = (data) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } });
writeFileSync(`${run}/seed.sql`, [
  row({ type: 'user', uuid: userUuid, session_id: sessionId, parent_tool_use_id: null, inputKind: 'human', message: { role: 'user', content: [{ type: 'text', text: 'Two photos for the row' }, image(small), image(big)] } }, 'user'),
  row({ type: 'assistant', uuid: assistantUuid, session_id: sessionId, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_read_one', name: 'Read', input: { file_path: '/art/big.png' } }] } }, 'assistant'),
  row({ type: 'user', uuid: resultUuid, session_id: sessionId, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_read_one', content: [image(small), image(big)] }] } }, 'user'),
].join(''));
execFileSync('sqlite3', [`${run}/data/daemon.db`, `.read ${run}/seed.sql`]);

const origin = `http://127.0.0.1:${port}`;
const evidence = {};
const pairing = rpc('device.pair.create', { kind: 'human', name: 'Photo row browser' });
assert.equal(pairing.approval, 'approved');
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}) });
let page;
const shot = (name) =>
  page.screenshot({ path: `${run}/evidence/${name}.png`, mask: [page.getByText(/\/data\/Neo$/)], maskColor: '#e5e7eb' });
try {
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  assert.equal((await page.request.post(`${origin}/pair`, { headers: { origin }, data: { code: pairing.code, name: 'Photo row browser' } })).status(), 200);
  await page.goto(`${origin}/session/${sessionId}`);
  await page.getByText('Two photos for the row').waitFor({ timeout: 30000 });
  const photos = page.getByRole('button', { name: /^Open attached image/i });
  await photos.first().waitFor({ timeout: 10000 });
  evidence.userPhotos = await photos.count();
  await shot('session-photos-row');
  await photos.first().click();
  const lightbox = page.getByTestId('attachment-lightbox');
  await lightbox.waitFor({ timeout: 10000 });
  evidence.userGallery = (await lightbox.innerText()).match(/\d+ \/ \d+/)?.[0] ?? 'single';
  await lightbox.locator('img').waitFor({ timeout: 10000 });
  await page.waitForTimeout(1000);
  await shot('session-photos-gallery');
  await page.keyboard.press('Escape');

  const reads = page.getByRole('button', { name: /^Open image read from \/art\/big\.png/i });
  await page.waitForTimeout(1500);
  if (!(await reads.count())) await page.getByText('Read', { exact: true }).first().click();
  await reads.first().waitFor({ timeout: 20000 });
  evidence.readPhotos = await reads.count();
  await shot('session-read-row');
  await reads.nth(1).click();
  await lightbox.waitFor({ timeout: 10000 });
  evidence.readGallery = (await lightbox.innerText()).match(/\d+ \/ \d+/)?.[0] ?? 'single';
  const full = lightbox.locator('img');
  await page.waitForFunction((el) => el.complete && el.naturalWidth > 0, await full.elementHandle(), { timeout: 20000 });
  evidence.readOpened = await full.evaluate((el) => ({ src: new URL(el.src).pathname.replace(/^.*(\/messages)/, '$1'), width: el.naturalWidth }));
  await page.waitForTimeout(1000);
  await shot('session-read-gallery');
} catch (error) {
  await shot('session-failure').catch(() => {});
  throw error;
} finally {
  writeFileSync(`${run}/evidence/session-photo-row.json`, JSON.stringify(evidence, null, 2));
  await browser.close();
}
console.log(JSON.stringify(evidence));
assert.equal(evidence.userGallery, '1 / 2');
assert.equal(evidence.readGallery, '2 / 2');
assert.equal(evidence.readOpened.width, 1600);
console.log('PASS: session photos and Read images open as one paged row');
