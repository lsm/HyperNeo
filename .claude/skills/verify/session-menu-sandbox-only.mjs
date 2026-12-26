import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const [step, port, run] = process.argv.slice(2);
assert(port && !['8399', '8499'].includes(port));
const before = process.env.VERIFY_PHASE === 'before';
const base = `http://127.0.0.1:${port}`;
const rpc = (name, input = {}) =>
  JSON.parse(
    execFileSync('bun', ['.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], {
      encoding: 'utf8',
    })
  ).reply;
const fixture = `${run}/session-menu.json`;

if (step === 'seed') {
  assert(
    rpc('rpc:providers.create', {
      params: { providerId: 'anthropic', displayName: 'Fixture', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 },
      credentials: { apiKey: 'sk-devproxy-test-key' },
    }).success
  );
  const workspace = `${run}/workspace`;
  mkdirSync(workspace, { recursive: true });
  const { sessionId } = rpc('rpc:session.create', {
    workspacePath: workspace,
    title: 'Synthetic saved mode',
    config: { model: 'haiku', provider: 'anthropic', thinkingLevel: 'off', sandbox: { enabled: false } },
  });
  assert(sessionId);
  const db = new DatabaseSync(`${run}/data/daemon.db`);
  db.prepare("UPDATE sessions SET config = json_set(config, '$.coordinatorMode', json('true')) WHERE id = ?").run(sessionId);
  db.prepare("INSERT INTO global_settings (id, settings, updated_at) VALUES (1, '{\"coordinatorMode\":true}', datetime('now')) ON CONFLICT(id) DO UPDATE SET settings = json_set(settings, '$.coordinatorMode', json('true'))").run();
  db.close();
  writeFileSync(fixture, JSON.stringify({ sessionId }));
  process.exit(0);
}

const { sessionId } = JSON.parse(readFileSync(fixture, 'utf8'));
const read = (sql, ...args) => {
  const db = new DatabaseSync(`${run}/data/daemon.db`, { readOnly: true });
  try {
    return db.prepare(sql).all(...args);
  } finally {
    db.close();
  }
};
const until = async (find, label) => {
  for (let i = 0; i < 80; i++) {
    const found = find();
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(label);
};
const messages = () =>
  read('SELECT b.sdk_message AS body FROM sdk_messages m JOIN sdk_message_bodies b USING (seq) WHERE m.session_id = ? ORDER BY seq', sessionId)
    .map(({ body }) => { try { return JSON.parse(body); } catch { return {}; } });
const receipt = { phase: before ? 'before' : 'after' };
const { chromium } = createRequire(import.meta.url)(process.env.VERIFY_PLAYWRIGHT || 'playwright');
const browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
  const made = rpc('device.pair.create', { kind: 'human' });
  const paired = await context.request.post(`${base}/pair`, { headers: { origin: base }, data: { code: made.code, name: 'Synthetic menu browser' } });
  assert.equal(paired.status(), 200);
  const page = await context.newPage();
  await page.goto(`${base}/session/${sessionId}`);
  const more = page.getByTitle('More options', { exact: true });
  await more.waitFor();
  await more.click();
  const sandbox = page.getByRole('button', { name: 'Sandbox Mode', exact: true });
  await sandbox.waitFor();
  receipt.coordinatorItems = await page.getByText('Coordinator Mode', { exact: true }).count();
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity));
  await page.screenshot({ path: `${run}/evidence/session-menu-${receipt.phase}.png` });
  await sandbox.click();
  await until(() => JSON.parse(read('SELECT config FROM sessions WHERE id = ?', sessionId)[0].config).sandbox?.enabled === true, 'Sandbox toggle did not save');
  await more.click();
  await sandbox.click();
  await until(() => JSON.parse(read('SELECT config FROM sessions WHERE id = ?', sessionId)[0].config).sandbox?.enabled === false, 'Sandbox toggle did not turn off');
  receipt.sandboxToggles = true;
  const composer = page.locator('textarea').first();
  await composer.fill('Synthetic hello');
  await composer.press('Enter');
  const init = await until(() => messages().find((m) => m.type === 'system' && m.subtype === 'init'), 'No turn started');
  const result = await until(() => messages().find((m) => m.type === 'result'), 'No turn finished');
  receipt.agents = init.agents;
  receipt.turnFailed = result.is_error;
  receipt.switchReply = rpc('rpc:session.coordinator.switch', { sessionId, coordinatorMode: false });
  receipt.savedMode = JSON.parse(read('SELECT config FROM sessions WHERE id = ?', sessionId)[0].config).coordinatorMode;
  await page.screenshot({ path: `${run}/evidence/session-turn-${receipt.phase}.png` });
  assert.equal(receipt.turnFailed, false);
  if (!before) {
    assert.equal(receipt.coordinatorItems, 0);
    for (const name of ['Coordinator', 'Coder', 'Verifier', 'VCS']) assert(!receipt.agents.includes(name), name);
    assert(receipt.switchReply.error, 'the removed switch must be refused');
    assert.equal(receipt.savedMode, true, 'saved user data stays as it was');
  }
  console.log(`PASS ${JSON.stringify(receipt)}`);
} finally {
  writeFileSync(`${run}/evidence/session-menu.json`, JSON.stringify(receipt, null, 2));
  await browser.close();
}
