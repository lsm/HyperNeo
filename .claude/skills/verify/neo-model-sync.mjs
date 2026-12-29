import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const [port, run] = process.argv.slice(2);
assert(port && run && port !== '8399');
const log = readFileSync(`${run}/daemon.log`, 'utf8');
assert(log.includes('HyperNeo Test Server') && log.includes(`Database: ${run}/`));
function rpc(name, input = {}) {
  const result = JSON.parse(execFileSync('bun', ['.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: port }, encoding: 'utf8',
  })).reply;
  assert(!result.error, JSON.stringify(result));
  return result;
}
assert(rpc('rpc:providers.create', {
  params: { providerId: 'anthropic', displayName: 'Anthropic fixture', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 },
  credentials: { apiKey: 'sk-devproxy-test-key' },
}).success);
const catalog = rpc('rpc:models.list', { forceRefresh: true }).models;
const find = (family) => {
  const model = catalog.find((entry) => entry.provider === 'anthropic' && entry.id.includes(family));
  assert(model, JSON.stringify(catalog));
  return model;
};
const sonnet = find('sonnet'), haiku = find('haiku');
assert.equal(rpc('neo.preferences.set', {
  model: sonnet.id, provider: 'anthropic', thinkingLevel: 'off',
  fallbacks: [{ model: haiku.id, provider: 'anthropic', thinkingLevel: 'off' }],
}).ok, true);

const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}) });
const evidence = { sonnet: sonnet.id, haiku: haiku.id, steps: [] };
const short = (model) => (model.id.includes('haiku') ? 'haiku' : 'sonnet');
let failure;
try {
  const base = `http://127.0.0.1:${port}`;
  const pairing = await browser.newContext();
  const made = rpc('device.pair.create', { kind: 'human' });
  assert.equal((await pairing.request.post(`${base}/pair`, { headers: { origin: base }, data: { code: made.code, name: 'Model sync browser' } })).status(), 200);
  const storageState = await pairing.storageState();
  await pairing.close();
  const context = await browser.newContext({ storageState, viewport: { width: 1280, height: 900 }, locale: 'en-US' });
  const neo = await context.newPage();
  await neo.goto(`http://127.0.0.1:${port}/neo`);
  await neo.getByRole('textbox', { name: 'Message Neo', exact: true }).focus();
  const neoPill = neo.getByRole('button', { name: 'Model and thinking', exact: true });
  await neoPill.waitFor();
  let root;
  await eventually(() => (root = rpc('neo.snapshot').sessionId));
  evidence.root = root;

  const legacy = await context.newPage();
  await legacy.goto(`http://127.0.0.1:${port}/session/${root}`);
  const legacyPill = legacy.getByRole('button', { name: 'Choose model and thinking', exact: true });
  await legacyPill.waitFor();
  await eventually(async () => (await legacyPill.isEnabled()) && (await legacyPill.getAttribute('title'))?.toLowerCase().includes('sonnet'));

  const settings = await context.newPage();
  await settings.goto(`${base}/settings?tab=neo`);
  const section = settings.getByRole('region', { name: 'Neo models' });
  const primary = section.getByRole('button', { name: 'Change Neo primary' });
  await primary.waitFor();
  const primaryText = () => section.locator('[data-model-row] [title]').first().getAttribute('title');
  const titles = async () => ({ neo: await neoPill.getAttribute('title'), legacy: await legacyPill.getAttribute('title') });
  const record = async (step, want, preferred = want[0]) => {
    await neo.getByRole("textbox", { name: 'Message Neo', exact: true }).focus();
    const ok = await eventually(async () => {
      const now = await titles();
      return want.every((text) => [now.neo, now.legacy].every((title) => title?.toLowerCase().includes(text.toLowerCase())));
    }, false);
    await eventually(async () => (await primaryText())?.toLowerCase().includes(preferred));
    const seen = { ...(await titles()), settings: await primaryText() };
    evidence.steps.push({ step, want, seen, ok });
    await neo.screenshot({ path: `${run}/evidence/${step}-neo.png`, animations: 'disabled' });
    await legacy.screenshot({ path: `${run}/evidence/${step}-legacy.png`, animations: 'disabled' });
    if (step === 'deferred') {
      await neoPill.screenshot({ path: `${run}/evidence/${step}-neo-pill.png` });
      await legacyPill.screenshot({ path: `${run}/evidence/${step}-legacy-pill.png` });
    }
    assert(ok, `${step}: both views should show ${want.join(' and ')}, saw ${JSON.stringify(seen)}`);
  };
  await record('start', [short(sonnet), 'Thinking: Off']);

  await legacyPill.click();
  const legacyMenu = legacy.getByRole('group', { name: 'Model and thinking settings', exact: true });
  await legacyMenu.getByRole('button', { name: `${haiku.display_name} · Anthropic`, exact: true }).click();
  await eventually(async () => (await legacyPill.isEnabled()) && (await legacyPill.getAttribute('title'))?.toLowerCase().includes('haiku'));
  if (!(await legacyMenu.count())) await legacyPill.click();
  await legacyMenu.getByRole('slider', { name: 'Thinking', exact: true }).evaluate((slider) => {
    slider.value = '2';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    slider.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await legacy.keyboard.press('Escape');
  await record('legacy-change', [short(haiku), 'Thinking: Medium']);
  await eventually(() => rpc('neo.snapshot').preferences?.model === haiku.id, false);
  evidence.savedAfterLegacy = rpc('neo.snapshot').preferences;
  assert.equal(evidence.savedAfterLegacy.model, haiku.id, 'a legacy pick must become Neo\'s saved model');

  await neoPill.click();
  const neoMenu = neo.getByRole('group', { name: 'Model and thinking settings', exact: true });
  await neoMenu.getByRole('button', { name: `${sonnet.display_name} · Anthropic`, exact: true }).click();
  await eventually(async () => await neoMenu.count() === 0 || (await neoPill.getAttribute('title'))?.toLowerCase().includes('sonnet'));
  if (await neoMenu.count()) await neo.keyboard.press('Escape');
  await record('neo-change', [short(sonnet), 'Thinking: Off']);

  assert(/^neo:[a-f0-9-]+$/.test(root));
  assert(/^[a-z0-9.-]+$/.test(haiku.id) && /^[a-z0-9.-]+$/.test(sonnet.id));
  const limits = JSON.stringify({
    ['anthropic/' + haiku.id]: { until: Date.now() + 3600000, fallback: 'anthropic/' + sonnet.id },
  });
  execFileSync('sqlite3', [run + '/data/daemon.db',
    `UPDATE sessions SET metadata=json_set(coalesce(metadata,'{}'),'$.modelLimits',json('${limits}')) WHERE id='${root}'`]);
  const promote = section.getByRole('button', { name: 'Make Neo model 2 primary' });
  await section.locator('details').filter({ has: settings.getByLabel('Make Neo model 2 primary') }).locator('summary').click();
  await promote.click();
  await settings.getByRole('button', { name: 'Confirm', exact: true }).click();
  await eventually(() => rpc('neo.snapshot').preferences?.model === haiku.id);
  assert.equal(rpc('rpc:session.model.get', { sessionId: root }).currentModel, sonnet.id);
  await record('deferred', [short(sonnet)], short(haiku));
  await legacyPill.click();
  await legacyMenu.getByRole('button', { name: `${sonnet.display_name} · Anthropic`, exact: true }).click();
  await record('restore', [short(sonnet)]);
  console.log('PASS: a model or thinking change in either view shows in the other without a reload.');
} catch (error) {
  failure = error;
} finally {
  writeFileSync(`${run}/evidence/neo-model-sync.json`, JSON.stringify(evidence, null, 2));
  await browser.close();
}
if (failure) throw failure;

async function eventually(check, required = true) {
  for (let i = 0; i < 40; i++) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (required) assert.fail('condition never held');
  return false;
}
