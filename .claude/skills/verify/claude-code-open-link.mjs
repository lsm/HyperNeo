import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';
import { revealAsk } from './queue-ask.mjs';

const [port, run, askId, backgroundAskId] = process.argv.slice(2);
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER });
try {
  const { reply } = JSON.parse(
    execFileSync(
      'bun',
      ['.claude/skills/verify/rpc.ts', 'device.pair.create', '{"kind":"human","name":"Browser"}'],
      { encoding: 'utf8' }
    )
  );
  const storageState = await pairMessageCopyBrowser(browser, {
    pairCode: reply.code,
    pairBase: `http://127.0.0.1:${process.env.VERIFY_PORT}`,
  });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    locale: 'en',
    storageState,
  });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const page = await context.newPage();
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort()
  );
  await page.goto(`http://127.0.0.1:${port}/neo?key=synthetic#card`);
  await page.getByRole('button', { name: 'Your work', exact: false }).click();
  const card = await revealAsk(page, askId);
  await card.waitFor({ state: 'visible' });
  await page.screenshot({ path: `${run}/evidence/card.png`, animations: 'disabled' });
  const background = await revealAsk(page, backgroundAskId);
  const copy = background.getByRole('button', { name: 'Copy attach command' });
  await copy.click();
  await page.getByText('Copied claude attach 1a2b3c4d', { exact: false }).waitFor();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  if (copied !== 'claude attach 1a2b3c4d') throw new Error(`clipboard: ${copied}`);
  await page.screenshot({ path: `${run}/evidence/attach.png`, animations: 'disabled' });
} finally {
  await browser.close();
}
