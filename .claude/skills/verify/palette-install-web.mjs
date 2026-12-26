import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const [port, run, expected, shot, path = '/neo', choose] = process.argv.slice(2);
assert(
  port && run && expected && shot && port !== '8399',
  'usage: palette-install-web.mjs <port> <run-dir> <expected> <shot> [path] [choose]'
);
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({
  headless: true,
  ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
});
const origin = `http://127.0.0.1:${port}`;
try {
  const { reply } = JSON.parse(
    execFileSync(
      'bun',
      [
        '.claude/skills/verify/rpc.ts',
        'device.pair.create',
        JSON.stringify({ kind: 'human', name: 'Palette browser' }),
      ],
      {
        env: { ...process.env, VERIFY_PORT: port, HYPERNEO_DATA_DIR: `${run}/data` },
        encoding: 'utf8',
      }
    )
  );
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: 'en-US' });
  const paired = await page.request.post(`${origin}/pair`, {
    headers: { origin },
    data: { code: reply.code, name: 'Palette browser' },
  });
  assert.equal(paired.status(), 200);
  const shown = async () => {
    await page
      .waitForFunction(() => localStorage.getItem('palette') !== null, null, { timeout: 15000 })
      .catch(() => {});
    return page.evaluate(() => document.documentElement.dataset.palette);
  };
  await page.goto(`${origin}${path}`);
  const first = await shown();
  if (path === '/neo') await page.locator('textarea').first().waitFor({ timeout: 30000 });
  await page.waitForTimeout(3000);
  for (const colorScheme of ['dark', 'light']) {
    await page.emulateMedia({ colorScheme });
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${run}/evidence/${shot}-${colorScheme}.png` });
  }
  console.log(`${shot}: palette=${first} expected=${expected}`);
  assert.equal(first, expected);
  await page.reload();
  assert.equal(await shown(), expected, 'palette after reload');
  if (choose) {
    await page.getByRole('button', { name: 'Settings' }).first().click();
    await page.locator('#neo-palette-setting').selectOption(choose);
    await page.reload();
    const chosen = await shown();
    console.log(`${shot}: chose ${choose}, after reload palette=${chosen}`);
    assert.equal(chosen, choose);
  }
} finally {
  await browser.close();
}
