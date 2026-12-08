import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const [port, run, quietMs = '35000'] = process.argv.slice(2);
assert(port && run && port !== '8399');
const log = readFileSync(`${run}/daemon.log`, 'utf8');
assert(log.includes('HyperNeo Test Server') && log.includes(`Database: ${run}/`));
mkdirSync(`${run}/evidence`, { recursive: true });
function rpc(name, input) {
  const response = JSON.parse(
    execFileSync('bun', ['.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], {
      env: { ...process.env, VERIFY_PORT: port },
      encoding: 'utf8',
    })
  );
  assert(!response.reply.error, JSON.stringify(response));
  return response.reply;
}
const root = rpc('neo.open', {}).sessionId;
const createGoal = (title) => {
  const reply = rpc('goal.session.create', {
    planner: { provider: 'anthropic', model: 'sonnet', effort: 'off' },
    sink: { id: 'neo.todo', settings: {} },
    ownerSessionId: root,
    title,
    doneTest: 'Done',
  });
  assert(reply.accepted, JSON.stringify(reply));
};
createGoal('First refresh goal');
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({
  headless: true,
  ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
});
let page;
const observed = { root };
const listReads = [];
const markKinds = [];
try {
  const base = `http://127.0.0.1:${port}`;
  const pair = rpc('device.pair.create', { kind: 'human', name: 'Synthetic goals browser' });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 1000 },
    locale: 'en-US',
  });
  const paired = await context.request.post(`${base}/pair`, {
    headers: { origin: base },
    data: { code: pair.code, name: 'Synthetic goals browser' },
  });
  assert.equal(paired.status(), 200);
  page = await context.newPage();
  page.on('websocket', (socket) => {
    socket.on('framesent', ({ payload }) => {
      const frame = JSON.parse(String(payload));
      if (frame.data?.name === 'goal.session.list') listReads.push(Date.now());
    });
    socket.on('framereceived', ({ payload }) => {
      const kinds = /"markKinds":(\[[^\]]*\])/.exec(String(payload))?.[1];
      if (kinds) markKinds.push(JSON.parse(kinds));
    });
  });
  await page.goto(`${base}/neo`);
  await page
    .getByRole('navigation', { name: 'Work views' })
    .getByRole('button', { name: 'Goals', exact: true })
    .click();
  const section = page.getByRole('region', { name: 'Goals', exact: true });
  await section.getByText('First refresh goal', { exact: true }).waitFor();
  observed.markKinds = markKinds.at(-1);
  assert(observed.markKinds?.includes('goal'), 'The daemon lists goal in markKinds');

  const quietFrom = Date.now();
  const readsBefore = listReads.length;
  await page.waitForTimeout(Number(quietMs));
  observed.quietMs = Date.now() - quietFrom;
  observed.listReadsWhileQuiet = listReads.length - readsBefore;
  assert.equal(observed.listReadsWhileQuiet, 0, 'The Goals tab must not poll');

  const changedAt = Date.now();
  createGoal('Second refresh goal');
  await section.getByText('Second refresh goal', { exact: true }).waitFor({ timeout: 5000 });
  observed.shownAfterMs = Date.now() - changedAt;
  observed.listReadsAfterChange = listReads.length - readsBefore;
  assert(observed.listReadsAfterChange >= 1);
  await page.screenshot({ path: `${run}/evidence/neo-goals-refresh.png` });
  observed.passed = true;
  console.log(
    `PASS: no goal list read in ${observed.quietMs} ms; new goal shown ${observed.shownAfterMs} ms after goal.changed. ${run}/evidence`
  );
} catch (error) {
  observed.error = String(error);
  await page?.screenshot({ path: `${run}/evidence/neo-goals-refresh-failure.png` });
  throw error;
} finally {
  observed.listReads = listReads.length;
  writeFileSync(`${run}/evidence/neo-goals-refresh.json`, JSON.stringify(observed, null, 2));
  await browser.close();
}
