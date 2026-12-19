import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';

const { chromium, devices } = createRequire(import.meta.url)('playwright');

const root = resolve(process.argv[2] || 'site-v2');
const out = process.argv[3] ? resolve(process.argv[3]) : await mkdtemp(join(tmpdir(), 'hyperneo-site-v2-'));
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

async function frameHash(page, id) {
  return page.evaluate((id) => {
    const c = document.getElementById(id);
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let h = 0;
    for (let i = 0; i < d.length; i += 97) h = (h * 31 + d[i]) | 0;
    return h;
  }, id);
}

const allDone = () => [...document.querySelectorAll('.todo')].every((t) => t.dataset.state === 'done');
const step = (page) => page.evaluate(() => document.getElementById('story').dataset.step);

async function story(page, label) {
  const shots = [];
  for (let k = 0; k < 5; k++) {
    await page.locator('.story-steps button').nth(k).click();
    await page.waitForTimeout(2200);
    await page.screenshot({ path: join(out, `${label}-story-${k + 1}.png`) });
    shots.push(await step(page));
  }
  check(shots.join('') === '01234', `${label}: each step button shows its step (${shots.join('')})`);
  const on = await page.locator('.story-lines li.on').count();
  check(on === 1, `${label}: one caption at a time (${on})`);
}

async function runAll(page, label) {
  await page.locator('#try').scrollIntoViewIfNeeded();
  for (const chip of await page.locator('.chip').all()) await chip.click();
  await page.waitForSelector('.todo .acts .yes', { timeout: 15000 });
  await page.locator('.play').screenshot({ path: join(out, `${label}-play-card.png`) });
  let approved = 0;
  const end = Date.now() + 45000;
  while (Date.now() < end) {
    if (await page.evaluate(allDone)) break;
    const yes = page.locator('.todo .acts .yes').first();
    if (await yes.count()) {
      await yes.click();
      approved++;
    } else {
      await page.waitForTimeout(250);
    }
  }
  check(approved === 2, `${label}: both approval cards approved (${approved})`);
  await page.waitForFunction(allDone, null, { timeout: 5000 });
  await page.waitForTimeout(600);
  await page.locator('.play').screenshot({ path: join(out, `${label}-play-done.png`) });
  check((await page.locator('.todo').count()) === 5, `${label}: five chips give five todos, all done`);
}

await session('desktop', { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 }, async (page) => {
  await page.waitForTimeout(1500);
  const first = await step(page);
  await page.screenshot({ path: join(out, 'desktop-first.png') });
  await page.waitForTimeout(3000);
  check(first !== (await step(page)), 'desktop: the story plays on its own');
  await page.click('.story-pause');
  const held = await step(page);
  await page.waitForTimeout(3200);
  check(held === (await step(page)), 'desktop: Pause holds the story');
  await page.click('.story-pause');
  await story(page, 'desktop');
  await page.locator('.story-steps button').nth(2).click();
  await page.waitForTimeout(2500);
  await page.click('.story-pause');
  await page.waitForTimeout(300);
  const pausedA = await frameHash(page, 'story-canvas');
  await page.waitForTimeout(1200);
  check(pausedA === (await frameHash(page, 'story-canvas')), 'desktop: Pause on step 3 holds the drawing still');
  await page.click('.story-pause');
  await page.locator('.story-steps button').nth(0).click();
  await page.waitForTimeout(10500);
  const resumed = await step(page);
  check(resumed !== '0', `desktop: the story resumes on its own after a step click (step ${resumed})`);
  check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'desktop: no horizontal overflow');
  await runAll(page, 'desktop');
  await page.fill('#ask', 'Cancel my unused photo app trial');
  await page.press('#ask', 'Enter');
  await page.waitForSelector('.todo .acts .no', { timeout: 15000 });
  await page.locator('.todo .acts .no').first().click();
  check((await page.locator('.todo[data-state="blocked"] .step').first().textContent()).includes('Nothing pressed'), 'desktop: Not now leaves the action undone');
  await page.screenshot({ path: join(out, 'desktop-full.png'), fullPage: true });
});

await session('phone', { ...devices['iPhone 13'] }, async (page) => {
  await page.waitForTimeout(1500);
  await page.screenshot({ path: join(out, 'phone-first.png') });
  check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'phone: no horizontal overflow');
  await story(page, 'phone');
  await runAll(page, 'phone');
  await page.screenshot({ path: join(out, 'phone-full.png'), fullPage: true });
});

await session('keyboard', { viewport: { width: 1280, height: 800 } }, async (page) => {
  const seen = [];
  for (let i = 0; i < 16; i++) {
    await page.keyboard.press('Tab');
    seen.push(await page.evaluate(() => {
      const el = document.activeElement;
      return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}:${(el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 24)}`;
    }));
  }
  notes.push(`tab order: ${seen.join(' | ')}`);
  check(seen.some((s) => s.startsWith('input#ask')), 'keyboard: composer reachable by Tab');
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('/');
  check(await page.evaluate(() => document.activeElement.id === 'ask'), 'keyboard: / focuses the composer');
  await page.keyboard.type('Fix the flaky login test');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.todo')?.dataset.state === 'done', null, { timeout: 20000 });
  check(true, 'keyboard: a typed ask reaches done');
});

await session('reduced', { viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' }, async (page) => {
  await page.waitForTimeout(800);
  const a = await frameHash(page, 'story-canvas');
  const s0 = await step(page);
  await page.waitForTimeout(3200);
  check(a === (await frameHash(page, 'story-canvas')) && s0 === (await step(page)), 'reduced motion: the story holds still');
  check(await page.locator('.story-pause').isHidden(), 'reduced motion: no Pause button');
  await page.screenshot({ path: join(out, 'reduced-first.png') });
  await story(page, 'reduced');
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
