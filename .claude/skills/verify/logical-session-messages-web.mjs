import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';

const [port, daemonPort, run] = process.argv.slice(2);
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.VERIFY_BROWSER || undefined,
});
const observed = {};
let page;
try {
  const storageState = await pairMessageCopyBrowser(browser, {
    pairBase: `http://127.0.0.1:${daemonPort}`,
    pairCode: readFileSync(0, 'utf8'),
  });
  page = await browser.newPage({ storageState, viewport: { width: 1280, height: 900 } });
  const browserErrors = [];
  page.on('pageerror', (error) => browserErrors.push(error.message));
  observed.browserErrors = browserErrors;
  let subscriptionId;
  let expandedRequests = 0;
  page.on('websocket', (socket) => {
    socket.on('framesent', ({ payload }) => {
      const request = JSON.parse(String(payload));
      if (request.data?.queryName === 'messages.bySession.logical')
        subscriptionId = request.data.subscriptionId;
      if (request.method === 'message.sessionTurn') expandedRequests++;
    });
    socket.on('framereceived', ({ payload }) => {
      const response = JSON.parse(String(payload));
      if (
        response.method !== 'liveQuery.snapshot' ||
        !subscriptionId ||
        response.data?.subscriptionId !== subscriptionId
      )
        return;
      observed.wire = {
        rows: response.data.rows.length,
        containsDetails: /"type":"tool_use"|Private test thought|Synthetic result/.test(
          JSON.stringify(response.data.rows)
        ),
      };
    });
  });
  page.setDefaultTimeout(15_000);
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort()
  );
  await page.goto(`http://127.0.0.1:${port}/neo`);
  const publication = page
    .locator('[data-public-entry]')
    .filter({ hasText: 'Inspect the synthetic session' });
  await publication.getByRole('button', { name: /^Open/ }).click();
  const pane = page.locator('.neo-session-pane');
  const summary = pane.getByRole('button', { name: /Working.*tool calls/ });
  await summary.waitFor();
  const prompt = pane
    .locator('.neo-message-bubble')
    .filter({ hasText: 'Original prompt before sixty tools' });
  await prompt.waitFor();
  observed.promptCount = await prompt.count();
  observed.summary = await summary.innerText();
  observed.turnSummaryCount = await pane
    .getByRole('button', { name: /\b(?:30|60) tool calls/ })
    .count();
  observed.systemInputCount = await pane.getByText('Synthetic urgent system event').count();
  const earlier = pane.getByRole('button', { name: 'Load earlier messages' });
  observed.earlierButton = await earlier.count();
  observed.closedDetailsRequests = expandedRequests;
  await page.screenshot({ path: `${run}/evidence/session-window.png`, animations: 'disabled' });
  console.log(JSON.stringify(observed));
  assert.equal(observed.promptCount, 1, 'The original prompt must appear in the first page');
  assert.match(observed.summary, /60 tool calls · 60 thinking/);
  assert.equal(observed.turnSummaryCount, 1);
  assert.equal(observed.systemInputCount, 0);
  assert.match(observed.summary, /sample-60\.txt\s+Running/);
  assert.deepEqual(observed.wire, { rows: 20, containsDetails: false });
  assert.equal(observed.closedDetailsRequests, 0);
  await summary.click();
  await pane.getByRole('button', { name: 'Read sample-60.txt', exact: true }).waitFor();
  observed.expandedTools = await pane
    .getByRole('button', { name: /^Read sample-\d+\.txt$/ })
    .count();
  assert.equal(observed.expandedTools, 60);
  assert.equal(expandedRequests, 1);
  await pane.getByRole('button', { name: 'Read sample-1.txt', exact: true }).click();
  await pane.getByText(/^Synthetic result 1\b/).waitFor();
  await page.screenshot({ path: `${run}/evidence/session-expanded.png`, animations: 'disabled' });
  await summary.click();
  const userBubble = (ordinal) =>
    pane
      .locator('.neo-message-bubble')
      .filter({ hasText: new RegExp(`^Earlier message ${ordinal}$`) });
  await userBubble(17).waitFor();
  assert.equal(await userBubble(16).count(), 0);
  await earlier.click();
  await userBubble(7).waitFor();
  assert.equal(await userBubble(6).count(), 0);
  await earlier.click();
  await userBubble(1).waitFor();
  observed.previousPages = 2;
  assert.equal(await prompt.count(), 1);
  assert.deepEqual(browserErrors, []);
} finally {
  writeFileSync(`${run}/evidence/observed.json`, JSON.stringify(observed, null, 2));
  if (page && !observed.summary)
    await page.screenshot({ path: `${run}/evidence/unexpected-screen.png` });
  await browser.close();
}
