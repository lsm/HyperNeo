import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const [out, lightId, darkId] = process.argv.slice(2);
const port = process.env.VERIFY_PORT;
assert(out && lightId && darkId && port && port !== '8399');
assert.equal(process.env.HYPERNEO_DATA_DIR, join(process.env.RUN, 'data'));

const rpc = (name, input) => {
  const reply = JSON.parse(
    execFileSync('bun', ['.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], {
      encoding: 'utf8',
    })
  ).reply;
  assert(!reply.error, JSON.stringify(reply));
  return reply;
};

const { chromium } = createRequire(import.meta.url)('playwright');
const origin = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER });
try {
  for (const [theme, sessionId] of [
    ['light', lightId],
    ['dark', darkId],
  ]) {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      colorScheme: theme,
      locale: 'en-US',
    });
    await context.addInitScript((selected) => localStorage.setItem('theme', selected), theme);
    const name = `Isolated ${theme} header browser`;
    const { code } = rpc('device.pair.create', { kind: 'human', name });
    const paired = await context.request.post(`${origin}/pair`, {
      headers: { origin },
      data: { code, name },
    });
    assert.equal(paired.status(), 200, 'Browser pairing failed');
    await context.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
    );
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    try {
      assert.equal(rpc('rpc:session.get', { sessionId }).session.status, 'archived');
      await page.goto(`${origin}/session/${sessionId}`);
      await page.getByTestId('chat-menu-btn').click();
      const unarchive = page.getByRole('menuitem', { name: 'Unarchive chat', exact: true });
      await unarchive.waitFor();
      assert.equal(await page.getByRole('menuitem', { name: 'Archive chat', exact: true }).count(), 0);
      await page.waitForTimeout(300);
      await page.screenshot({
        path: join(out, `header-menu-${theme}.png`),
        animations: 'disabled',
        mask: [page.getByTestId('chat-header-folder')],
        maskColor: '#888888',
      });
      await unarchive.click();
      await page.getByText(/^Chat unarchived/).waitFor();
      const { session } = rpc('rpc:session.get', { sessionId });
      assert.equal(session.status, 'active');
      assert.equal(session.archivedAt, undefined);
      await page.getByTestId('chat-menu-btn').click();
      await page.getByRole('menuitem', { name: 'Archive chat', exact: true }).waitFor();
      assert.equal(await page.getByRole('menuitem', { name: 'Unarchive chat', exact: true }).count(), 0);
      await page.keyboard.press('Escape');
      const message = rpc('rpc:message.send', { sessionId, content: 'Reply after header unarchive' });
      assert(message.messageId);
      console.log(`PASS: ${theme} chat header menu restored an archived chat that accepted a message`);
    } catch (error) {
      await page.screenshot({ path: join(out, `header-${theme}-failure.png`) });
      throw error;
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
}
