import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const [out, ...items] = process.argv.slice(2);
assert(out && items.length, 'usage: question-card-sheet.mjs <out.png> <label=png>...');
const escape = (value) => value.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const cells = items.map((item) => {
  const at = item.indexOf('=');
  const label = item.slice(0, at);
  const data = readFileSync(item.slice(at + 1)).toString('base64');
  return `<figure><figcaption>${escape(label)}</figcaption><img src="data:image/png;base64,${data}"></figure>`;
});
const html = `<!doctype html><style>
body{margin:0;padding:24px;background:#888;font:600 20px system-ui;display:flex;gap:24px;align-items:flex-start;width:max-content}
figure{margin:0;display:flex;flex-direction:column;gap:10px}
figcaption{color:#fff}
img{width:420px;border-radius:8px}
</style>${cells.join('')}`;
const { chromium } = createRequire(import.meta.url)(process.env.VERIFY_PLAYWRIGHT ?? 'playwright');
const browser = await chromium.launch({ headless: true, ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 48 + items.length * 444, height: 600 } });
  await page.setContent(html, { waitUntil: 'load' });
  await page.waitForFunction(() => [...document.images].every((image) => image.complete && image.naturalWidth > 0));
  await page.screenshot({ path: out, fullPage: true });
  console.log(out);
} finally {
  await browser.close();
}
