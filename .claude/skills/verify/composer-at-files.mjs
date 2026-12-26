import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const [port, run, evidence] = process.argv.slice(2);
assert(port && port !== '8399');
const before = process.env.VERIFY_PHASE === 'before';
const phase = before ? 'before' : 'after';
const base = `http://127.0.0.1:${port}`;
const rpc = (method, params) =>
  JSON.parse(
    execFileSync('bun', ['.claude/skills/verify/rpc.ts', method, JSON.stringify(params)], {
      encoding: 'utf8',
    })
  ).reply;
const { chromium } = createRequire(import.meta.url)(process.env.VERIFY_PLAYWRIGHT || 'playwright');
const browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER });
try {
  const created = rpc('rpc:session.create', {
    workspacePath: `${run}/workspace`,
    title: 'At files',
    worktreeMode: 'direct',
    config: { provider: 'anthropic', model: 'sonnet', thinkingLevel: 'medium' },
  });
  const sessionId = created.sessionId;
  assert(sessionId, JSON.stringify(created));
  const made = rpc('device.pair.create', { kind: 'human' });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const paired = await context.request.post(`${base}/pair`, {
    headers: { origin: base },
    data: { code: made.code, name: 'Synthetic composer browser' },
  });
  assert.equal(paired.status(), 200);
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  await page.goto(`${base}/session/${sessionId}`);
  const composer = page.locator('textarea').last();
  await composer.click();
  await composer.pressSequentially('see @note');
  await page.waitForTimeout(2000);
  await page.screenshot({ path: `${evidence}/${phase}-composer.png` });
  const listed = await page.getByText('src/first-note.md').count();
  assert.equal(listed > 0, before, `file suggestions listed=${listed}`);
  console.log(`${phase}: typing @note lists ${listed} file entries`);

  await composer.fill('see @ref{file:src/first-note.md} please');
  await composer.press('Meta+Enter');
  const token = page.getByTestId('mention-token');
  await token.waitFor();
  await token.hover();
  const popover = page.getByTestId('mention-token-popover');
  await popover.waitFor();
  await page.waitForTimeout(1000);
  await page.screenshot({ path: `${evidence}/${phase}-mention.png` });
  console.log(`${phase}: saved token renders, popover reads ${JSON.stringify(await popover.textContent())}`);

  const search = rpc('rpc:reference.search', { sessionId, query: 'note' });
  console.log(`${phase}: reference.search replies ${JSON.stringify(search)}`);
  assert.equal(Boolean(search.results), before);
  console.log('PASS');
} finally {
  await browser.close();
}
