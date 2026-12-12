import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';

const [port, daemonPort, run] = process.argv.slice(2);
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({
  headless: true,
  ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
});
try {
  const storageState = await pairMessageCopyBrowser(browser, {
    pairBase: `http://127.0.0.1:${daemonPort}`,
    pairCode: readFileSync(0, 'utf8'),
  });
  const page = await browser.newPage({ storageState, locale: 'en-US', viewport: { width: 1400, height: 960 } });
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort()
  );
  await page.goto(`http://127.0.0.1:${port}/neo`);
  const chat = page.locator('[aria-label="Public conversation"]');
  await chat.getByText('Check the draft before sending it.', { exact: true }).waitFor();
  await chat.getByText('Re: Check the draft before sending it.', { exact: true }).waitFor();
  const card = chat.locator('[data-chat-question]').filter({ hasText: 'Which draft should we check?' });
  const choice = card.locator('[data-choice-option]', { hasText: 'Short draft' });
  await choice.waitFor();
  await page.screenshot({ path: join(run, 'evidence/standalone-question.png'), animations: 'disabled' });
  const inbox = page.locator('[data-human-queue] [data-ask-question]').filter({ hasText: 'Which draft should we check?' });
  const quote = page.getByRole('region', { name: 'Replying to Neo: Which draft should we check?' });
  for (const surface of [card, inbox]) {
    await surface.getByRole('button', { name: 'Reply in chat', exact: true }).click({ timeout: 5000 });
    await quote.waitFor({ timeout: 5000 });
    await quote.getByRole('button').click();
  }
  await choice.click();
  await chat.locator('[data-card-reply-line]').getByText('You chose: Short draft', { exact: true }).waitFor();
  await page.screenshot({ path: join(run, 'evidence/standalone-answer.png'), animations: 'disabled' });
} finally {
  await browser.close();
}
