import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pairMessageCopyBrowser } from './neo-whole-message-copy-web.mjs';

const [port, daemonPort, run, phase] = process.argv.slice(2);
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({
  headless: true,
  ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
});
const evidence = `${run}/evidence`;
const observed = { operations: [], entries: {} };
try {
  const storageState = await pairMessageCopyBrowser(browser, {
    pairBase: `http://127.0.0.1:${daemonPort}`,
    pairCode: readFileSync(0, 'utf8'),
  });
  const page = await browser.newPage({ storageState, viewport: { width: 1280, height: 874 } });
  page.on('websocket', (socket) =>
    socket.on('framesent', ({ payload }) => {
      try {
        const frame = JSON.parse(String(payload));
        const call = frame?.data ?? frame;
        if (call?.name) observed.operations.push([call.name, JSON.stringify(call.input ?? null)]);
      } catch {}
    })
  );
  await page.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort()
  );
  await page.goto(`http://127.0.0.1:${port}/neo`);
  const chat = page.locator('[aria-label="Public conversation"]');
  await chat.waitFor();
  await chat.getByText('Reply 55', { exact: true }).waitFor();
  const entries = () =>
    chat.locator('[data-public-entry]').evaluateAll((rows) => rows.map((row) => row.dataset.publicEntry));
  const shot = (name) => page.screenshot({ path: `${evidence}/${phase}-${name}.png`, animations: 'disabled' });
  const kinds = async () => {
    const keys = (await entries()).map((key) => JSON.parse(key)[1]);
    return Object.fromEntries([...new Set(keys)].map((kind) => [kind, keys.filter((k) => k === kind).length]));
  };
  await page.locator(`[data-public-entry*='"ask"']`).first().waitFor();
  observed.entries.first = await kinds();
  await chat.getByText('Still waiting on you?').first().waitFor();
  await shot('newest');
  const earlier = chat.getByRole('button', { name: 'Load earlier saved conversation' });
  let guard = 0;
  while ((await earlier.count()) > 0 && guard++ < 20) {
    const before = (await entries()).length;
    await earlier.click();
    await page.waitForFunction(
      ([selector, count]) => document.querySelectorAll(selector).length > count,
      ['[aria-label="Public conversation"] [data-public-entry]', before]
    ).catch(() => undefined);
    if (guard === 1) await shot('earlier-once');
  }
  const all = await entries();
  assert.equal(new Set(all).size, all.length, 'entry keys are unique');
  observed.entries.all = await kinds();
  assert(observed.entries.all.ask >= 56, JSON.stringify(observed.entries));
  assert(observed.entries.all.publication >= 55, JSON.stringify(observed.entries));
  await chat.getByText('Message 1', { exact: true }).waitFor();
  const text = await chat.innerText();
  assert(text.indexOf('Message 1') < text.indexOf('Reply 55'));
  observed.answerCount = await chat.locator('button[data-chat-answer]').count();
  assert(observed.answerCount >= 10, `answered cards shown: ${observed.answerCount}`);
  const scroller = await chat.evaluateHandle((node) => {
    let element = node;
    while (element && element.scrollHeight <= element.clientHeight + 1) element = element.parentElement;
    return element ?? node;
  });
  const jump = (top) => scroller.evaluate((node, value) => (node.scrollTop = value ?? node.scrollHeight), top);
  await jump(0);
  await shot('all-top');
  await chat.getByText('Asked: Proceed with M06?').scrollIntoViewIfNeeded();
  await shot('all-middle');
  await jump();
  await shot('all-bottom');
  const notice = chat.getByText('synthetic-1 needs you').first();
  await notice.scrollIntoViewIfNeeded();
  observed.notice = await notice.isVisible();
  assert(observed.notice, 'session notice is shown in the loaded history');
  await shot('notice');
  await page.getByRole('button', { name: 'Scheduled', exact: true }).first().click();
  await page.locator('#neo-preview-work-panel [data-session-schedules]').waitFor();
  observed.wake = (await page.locator('[data-wake]').count()) > 0;
  assert.equal(observed.wake, false, 'wake bookkeeping stays out of Scheduled');
  await shot('wake');
  await page.getByRole('button', { name: 'Inbox', exact: true }).first().click().catch(() => undefined);
  await page.reload();
  await chat.getByText('Reply 55', { exact: true }).waitFor();
  await shot('reloaded');
  const names = observed.operations.map(([name]) => name);
  observed.timelineReads = names.filter((name) => name === 'neo.conversation.timeline.read').length;
  observed.legacyReads = names.filter(
    (name) => name === 'neo.conversation.asks.read' || name === 'neo.publication.read'
  ).length;
  observed.snapshotInputs = [
    ...new Set(observed.operations.filter(([name]) => name === 'neo.snapshot' || name === 'neo.open').map(([, input]) => input)),
  ];
  if (phase === 'after') {
    assert(observed.timelineReads > 0);
    assert.equal(observed.legacyReads, 0);
    assert.deepEqual(observed.snapshotInputs, ['{"answers":false}']);
  } else {
    assert.equal(observed.timelineReads, 0);
    assert(observed.legacyReads > 0);
  }
  console.log(`${phase}: ${JSON.stringify(observed.entries.all)} answers ${observed.answerCount}`);
} catch (error) {
  const failedPage = browser.contexts().at(-1)?.pages().at(-1);
  writeFileSync(`${evidence}/failed-${phase}.txt`, (await failedPage?.locator('body').innerText().catch(() => '')) ?? '');
  await browser.contexts().at(-1)?.pages().at(-1)?.screenshot({ path: `${evidence}/failed-${phase}.png` });
  throw error;
} finally {
  await browser.close();
  writeFileSync(`${evidence}/${phase}.json`, JSON.stringify(observed, null, 2));
}
