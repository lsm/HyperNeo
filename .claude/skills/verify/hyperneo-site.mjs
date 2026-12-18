import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';

const { chromium, devices } = createRequire(import.meta.url)('playwright');

const root = resolve(process.argv[2] || 'site');
const out = process.argv[3] ? resolve(process.argv[3]) : await mkdtemp(join(tmpdir(), 'hyperneo-site-'));
await mkdir(out, { recursive: true });

const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};
const server = createServer(async (req, res) => {
  let path;
  try {
    path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname));
  } catch {
    res.writeHead(400).end();
    return;
  }
  const file = join(root, path.endsWith('/') ? `${path}index.html` : path);
  if (file !== root && !file.startsWith(`${root}${sep}`)) {
    res.writeHead(403).end();
    return;
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': types[extname(file)] || 'application/octet-stream' }).end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const url = `http://127.0.0.1:${server.address().port}/`;

const bad = await fetch(`${url}%ff`).then((r) => r.status, (e) => e.message);
const after = await fetch(url).then((r) => r.status, (e) => e.message);
if (bad !== 400 || after !== 200) {
  console.log(`PROBLEMS\nserver: malformed path gave ${bad}, then the page gave ${after}`);
  process.exit(1);
}

const browser = await chromium.launch({
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
});
const problems = [];
const notes = [];

async function session(name, options, fn) {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`${name}: console ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
  page.on('request', (r) => { if (!r.url().startsWith(url)) problems.push(`${name}: outside request ${r.url()}`); });
  page.on('response', (r) => { if (r.status() >= 400) problems.push(`${name}: ${r.status()} ${r.url()}`); });
  await page.goto(url, { waitUntil: 'networkidle' });
  try { await fn(page); } finally { await context.close(); }
}

function check(ok, text) {
  if (!ok) problems.push(text);
  else notes.push(`ok: ${text}`);
}

async function frameHash(page) {
  return page.evaluate(() => {
    const c = document.getElementById('field');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let h = 0;
    for (let i = 0; i < d.length; i += 97) h = (h * 31 + d[i]) | 0;
    return h;
  });
}

async function runAll(page, label) {
  await page.locator('#try').scrollIntoViewIfNeeded();
  for (const chip of await page.locator('.chip').all()) await chip.click();
  await page.waitForSelector('.todo .card .yes', { timeout: 15000 });
  await page.locator('.stage').screenshot({ path: join(out, `${label}-stage-card.png`) });
  let approved = 0;
  const end = Date.now() + 45000;
  while (Date.now() < end) {
    if (await page.evaluate(() => [...document.querySelectorAll('.todo')].every((t) => t.dataset.state === 'done'))) break;
    const yes = page.locator('.todo .card .yes').first();
    if (await yes.count()) {
      await yes.click();
      approved++;
    } else {
      await page.waitForTimeout(250);
    }
  }
  check(approved === 2, `${label}: both approval cards approved (${approved})`);
  await page.waitForFunction(() => [...document.querySelectorAll('.todo')].every((t) => t.dataset.state === 'done'), null, { timeout: 5000 });
  await page.locator('.stage').screenshot({ path: join(out, `${label}-stage-done.png`) });
  check((await page.locator('.todo').count()) === 5, `${label}: five chips give five todos, all done`);
}

await session('desktop', { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 }, async (page) => {
  await page.waitForTimeout(2000);
  await page.screenshot({ path: join(out, 'desktop-first.png') });
  const a = await frameHash(page);
  await page.waitForTimeout(300);
  check(a !== (await frameHash(page)), 'desktop: hero field animates');
  await page.mouse.move(700, 450);
  await page.mouse.move(1040, 430, { steps: 15 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(out, 'desktop-pointer.png') });
  check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'desktop: no horizontal overflow');
  await runAll(page, 'desktop');
  await page.fill('#ask', 'Cancel my unused photo app trial');
  await page.press('#ask', 'Enter');
  await page.waitForSelector('.todo .card .no', { timeout: 15000 });
  await page.locator('.todo .card .no').first().click();
  check((await page.locator('.todo[data-state="blocked"] .step').first().textContent()).includes('Nothing was pressed'), 'desktop: Not now leaves the action undone');
  await page.screenshot({ path: join(out, 'desktop-full.png'), fullPage: true });
});

await session('phone', { ...devices['iPhone 13'] }, async (page) => {
  await page.waitForTimeout(2000);
  await page.screenshot({ path: join(out, 'phone-first.png') });
  check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'phone: no horizontal overflow');
  await runAll(page, 'phone');
  await page.screenshot({ path: join(out, 'phone-full.png'), fullPage: true });
});

await session('keyboard', { viewport: { width: 1280, height: 800 } }, async (page) => {
  const seen = [];
  for (let i = 0; i < 14; i++) {
    await page.keyboard.press('Tab');
    seen.push(await page.evaluate(() => {
      const el = document.activeElement;
      return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}:${(el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 24)}`;
    }));
  }
  notes.push(`tab order: ${seen.join(' | ')}`);
  check(seen.some((s) => s.startsWith('input#ask')), 'keyboard: composer reachable by Tab');
  await page.keyboard.press('Escape');
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('/');
  check(await page.evaluate(() => document.activeElement.id === 'ask'), 'keyboard: / focuses the composer');
  await page.keyboard.type('Fix the flaky login test');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.todo')?.dataset.state === 'done', null, { timeout: 20000 });
  check(true, 'keyboard: a typed ask reaches done');
});

await session('microphone', { viewport: { width: 1280, height: 800 }, permissions: ['microphone'] }, async (page) => {
  await page.evaluate(() => {
    window.__streams = [];
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => {
      await new Promise((ok) => setTimeout(ok, 300));
      const s = await real(c);
      window.__streams.push(s);
      return s;
    };
    const voice = document.getElementById('voice');
    voice.click();
    voice.click();
  });
  await page.waitForFunction(() => document.getElementById('voice').getAttribute('aria-pressed') === 'true', null, { timeout: 10000 });
  await page.waitForTimeout(800);
  const level = await page.evaluate(
    () =>
      new Promise((done) => {
        let max = 1;
        const end = performance.now() + 2500;
        const read = () => {
          const m = document.querySelector('#voice .dot').style.transform.match(/scale\(([\d.]+)/);
          if (m) max = Math.max(max, Number.parseFloat(m[1]));
          if (performance.now() < end) setTimeout(read, 20);
          else done(max);
        };
        read();
      }),
  );
  check(level > 1, `microphone: the level meter moves while listening (scale ${level})`);
  await page.click('#voice');
  await page.waitForTimeout(300);
  const live = await page.evaluate(() => window.__streams.flatMap((s) => s.getTracks()).filter((t) => t.readyState === 'live').length);
  check(live === 0, `microphone: a double click then Stop leaves no live track (${live} live)`);
});

await session('reduced', { viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' }, async (page) => {
  await page.waitForTimeout(800);
  const a = await frameHash(page);
  await page.waitForTimeout(600);
  check(a === (await frameHash(page)), 'reduced motion: hero field holds still');
  await page.screenshot({ path: join(out, 'reduced-first.png') });
  await runAll(page, 'reduced');
});

await browser.close();
server.close();
console.log(notes.join('\n'));
if (problems.length) {
  console.log(`\nPROBLEMS\n${problems.join('\n')}`);
  process.exit(1);
}
console.log(`\nall checks passed; evidence in ${out}`);
