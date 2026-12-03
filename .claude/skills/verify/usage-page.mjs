import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const [port, run] = process.argv.slice(2);
assert(port && run && port !== '8399');
const log = readFileSync(`${run}/daemon.log`, 'utf8');
assert(log.includes('HyperNeo Test Server') && log.includes(`Database: ${run}/`));
const env = { ...process.env, VERIFY_PORT: port, HYPERNEO_DATA_DIR: `${run}/data` };
function op(input, name = 'usage.query') {
  const out = execFileSync('bun', ['.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], {
    env,
    encoding: 'utf8',
  });
  const reply = JSON.parse(out).reply;
  assert(!reply.error, JSON.stringify(reply));
  return reply.value ?? reply;
}
function cli(args) {
  return JSON.parse(execFileSync('bun', ['packages/cli/main.ts', 'usage', ...args], { env, encoding: 'utf8' }));
}

const to = new Date().toISOString();
const from = new Date(Date.now() - 7 * 86_400_000).toISOString();
const calls = (result) => result.rows.reduce((sum, row) => sum + row.calls, 0);
let ready = { rows: [] };
for (let i = 0; i < 120 && calls(ready) < 6; i++) {
  ready = op({ from, to, bucket: 'day', groupBy: 'source' });
  if (calls(ready) < 6) await new Promise((resolve) => setTimeout(resolve, 500));
}
assert.equal(calls(ready), 6, 'usage.ingest read all six synthetic calls');

execFileSync('sqlite3', [
  `${run}/data/daemon.db`,
  `INSERT INTO sessions (id, title, created_at, last_active_at, status, config, metadata, sdk_session_id) VALUES
     ('hn-proof','hn-proof','2026-12-01','2026-12-01','active','{}','{}','s-hyperneo'),
     ('neo:proof','neo:proof','2026-12-01','2026-12-01','active','{}','{}','s-neo');
   INSERT INTO work_started_sessions (adapter, id, started_at, todo_id) VALUES
     ('hyperneo','hn-proof',0,'todo-hyperneo'),
     ('claude-code','s-code',0,NULL),
     ('codex-desktop','rollout-codex',0,'todo-codex');`,
]);

const evidence = { range: { from, to }, splits: {} };
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({
  headless: true,
  ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
});
try {
  const origin = `http://127.0.0.1:${port}`;
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US' });
  const { code } = op({ kind: 'human', name: 'Usage proof browser' }, 'device.pair.create');
  const paired = await context.request.post(`${origin}/pair`, {
    headers: { origin },
    data: { code, name: 'Usage proof browser' },
  });
  assert.equal(paired.status(), 200, 'Browser pairing failed');
  const page = await context.newPage();
  await page.goto(`${origin}/settings?tab=usage`);
  const totals = page.getByRole('table', { name: 'Totals' });
  await totals.waitFor().catch(async (error) => {
    await page.screenshot({ path: `${run}/evidence/usage-page-failed.png`, fullPage: true });
    throw error;
  });
  for (const split of ['source', 'model', 'attribution']) {
    await page.getByLabel('Split by', { exact: true }).selectOption(split);
    const viaOp = op({ from: new Date(Date.parse(to) - 7 * 86_400_000).toISOString(), to, bucket: 'day', groupBy: split });
    const viaCli = cli(['--to', to, '--by', split]);
    assert.deepEqual(viaCli, viaOp, `CLI and usage.query agree for ${split}`);
    const groups = [...new Set(viaOp.rows.map((row) => row.group))].sort();
    await page.waitForFunction(
      ([want]) => {
        const table = document.querySelector('table[aria-label="Totals"]');
        const got = [...(table?.querySelectorAll('tbody tr') ?? [])].map((tr) => tr.children[0].textContent);
        return JSON.stringify(got.sort()) === JSON.stringify(want);
      },
      [groups]
    );
    const shown = await totals.locator('tbody tr').evaluateAll((trs) =>
      trs.map((tr) => [...tr.children].map((td) => td.textContent))
    );
    for (const group of groups) {
      const rows = viaOp.rows.filter((row) => row.group === group);
      const cells = shown.find((cells) => cells[0] === group);
      assert.equal(Number(cells[1]), rows.reduce((sum, row) => sum + row.calls, 0), `${split}/${group} calls`);
      const cached = rows.filter((row) => row.cacheHitRate);
      if (rows.every((row) => row.cacheHitRate === null)) assert.equal(cells[3], 'not reported');
      else if (cached.length === rows.filter((row) => row.cacheHitRate !== null).length) {
        const read = cached.reduce((sum, row) => sum + row.cacheRead, 0);
        const input = cached.reduce((sum, row) => sum + row.cacheRead / row.cacheHitRate, 0);
        assert.equal(cells[3], `${Math.round((read / input) * 100)}%`, `${split}/${group} cache hit`);
      }
    }
    assert.equal(calls(viaOp), 6, `${split} view counts every call once`);
    await page.screenshot({ path: `${run}/evidence/usage-page-${split}.png`, fullPage: true });
    evidence.splits[split] = { groups, shown };
  }
  await page.getByLabel('Bucket', { exact: true }).selectOption('hour');
  await page.getByRole('table', { name: 'By bucket' }).waitFor();
  const hourly = op({ from, to, bucket: 'hour', groupBy: 'attribution' });
  assert.equal(calls(hourly), 6, 'hourly view counts every call once');
  await page.screenshot({ path: `${run}/evidence/usage-page-hourly.png`, fullPage: true });
  evidence.hourlyRows = hourly.rows.length;
  evidence.unavailable = ready.unavailable;
  writeFileSync(`${run}/evidence/usage-page.json`, JSON.stringify(evidence, null, 2));
  console.log(
    `PASS: page, CLI and usage.query agree for source, model and attribution; 6 calls each; groups ${JSON.stringify(Object.fromEntries(Object.entries(evidence.splits).map(([k, v]) => [k, v.groups])))}`
  );
} finally {
  await browser.close();
}
