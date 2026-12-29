// Neo is mid-reply; /neo picks Haiku then Medium thinking. Both must be kept as
// "switches next turn" and both must apply once the reply ends.
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const [port, run] = process.argv.slice(2);
assert(port && run && port !== '8399');
assert(readFileSync(`${run}/daemon.log`, 'utf8').includes(`Database: ${run}/`));
function rpc(name, input = {}) {
  const result = JSON.parse(execFileSync('bun', ['.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: port }, encoding: 'utf8',
  })).reply;
  assert(!result.error, JSON.stringify(result));
  return result;
}
const row = (id) => {
  const [config, metadata, state] = JSON.parse(execFileSync('sqlite3', ['-json', `${run}/data/daemon.db`,
    `select config, metadata, processing_state from sessions where id = '${id}'`], { encoding: 'utf8' }) || '[{}]')
    .map((r) => [r.config, r.metadata, r.processing_state].map((v) => (v ? JSON.parse(v) : null)))[0];
  return { model: config?.model, thinking: config?.thinkingLevel, pending: metadata?.pendingModelSwitch ?? null, status: state?.status };
};
assert(rpc('rpc:providers.create', {
  params: { providerId: 'anthropic', displayName: 'Anthropic fixture', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 },
  credentials: { apiKey: 'sk-devproxy-test-key' },
}).success);
const catalog = rpc('rpc:models.list', { forceRefresh: true }).models;
const find = (family) => catalog.find((m) => m.provider === 'anthropic' && m.id.includes(family));
// Anthropic -> custom endpoint never switches live, so a pick waits for the next turn.
rpc('rpc:customEndpoints.add', { endpoint: {
  id: 'busy-target', name: 'Busy Target', type: 'anthropic-messages',
  baseUrl: `http://127.0.0.1:${process.env.VERIFY_MOCK_PORT}`, models: [{ id: 'busy-target', name: 'Busy Target' }],
} });
const listed = rpc('rpc:models.list', { forceRefresh: true }).models;
const sonnet = find('sonnet'), target = listed.find((m) => m.provider === 'custom:busy-target');
assert(sonnet && target, JSON.stringify(listed));
assert.equal(rpc('neo.preferences.set', {
  model: sonnet.id,
  provider: 'anthropic',
  thinkingLevel: 'off',
  fallbacks: [{ model: target.id, provider: target.provider, thinkingLevel: 'off' }],
}).ok, true);

const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}) });
const evidence = { sonnet: sonnet.id, target: target.id, steps: [] };
let failure, page;
try {
  const base = `http://127.0.0.1:${port}`;
  const pairing = await browser.newContext();
  const made = rpc('device.pair.create', { kind: 'human' });
  assert.equal((await pairing.request.post(`${base}/pair`, { headers: { origin: base }, data: { code: made.code, name: 'Model busy browser' } })).status(), 200);
  const storageState = await pairing.storageState();
  await pairing.close();
  page = await (await browser.newContext({ storageState, viewport: { width: 1280, height: 900 }, locale: 'en-US' })).newPage();
  await page.goto(`${base}/neo`);
  const pill = page.getByRole('button', { name: 'Model and thinking', exact: true });
  const menu = page.getByRole('group', { name: 'Model and thinking settings', exact: true });
  const box = page.getByRole('textbox', { name: 'Message Neo', exact: true });
  await box.focus();
  await pill.waitFor();
  let root;
  await eventually(() => (root = rpc('neo.snapshot').sessionId));
  await eventually(() => row(root).model === sonnet.id);
  const record = async (step, check) => {
    await box.focus();
    const seen = { title: await pill.getAttribute('title'), text: await pill.innerText(), session: row(root) };
    evidence.steps.push({ step, seen });
    await page.screenshot({ path: `${run}/evidence/${step}.png`, animations: 'disabled' });
    assert(check(seen), `${step}: ${JSON.stringify(seen)}`);
  };

  writeFileSync(`${run}/hold`, 'Hello Neo');
  await box.fill('Hello Neo');
  await box.press('Enter');
  await eventually(() => row(root).status === 'processing');
  await record('busy', (s) => s.title.includes('Thinking: Off') && s.session.status === 'processing');

  await pill.click();
  await menu.waitFor();
  await page.screenshot({ path: `${run}/evidence/menu-open.png`, animations: 'disabled' });
  await menu.getByRole('button', { name: new RegExp(`^${target.display_name} · `) }).click();
  await eventually(() => row(root).pending?.model === target.id);
  if (!(await menu.count())) {
    await box.focus();
    await pill.click();
  }
  const slider = menu.getByRole('slider', { name: 'Thinking', exact: true });
  await eventually(async () => (await slider.isEnabled()) && (await pill.innerText()).includes('Busy Target'));
  await slider.evaluate((slider) => {
    slider.value = '2';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    slider.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await eventually(() => row(root).pending?.thinkingLevel === 'medium');
  await page.keyboard.press('Escape');
  await record('picked-while-busy', (s) =>
    s.title.includes('Sonnet') && s.title.includes('Thinking: Off') &&
    s.text.includes('Busy Target') && s.text.includes('switches next turn') &&
    s.session.model === sonnet.id && s.session.status === 'processing' &&
    s.session.pending?.model === target.id && s.session.pending?.thinkingLevel === 'medium');

  rmSync(`${run}/hold`);
  await eventually(() => row(root).status === 'idle' && !row(root).pending);
  await box.focus();
  await eventually(async () => !(await pill.innerText()).includes('switches next turn'), false);
  await record('applied', (s) =>
    s.session.model === target.id && s.session.thinking === 'medium' &&
    s.title.includes('Busy Target') && s.title.includes('Thinking: Medium') && !s.text.includes('switches next turn'));
  console.log('PASS: model and thinking picked while Neo replies are both kept for the next turn and applied after it.');
} catch (error) {
  failure = error;
  await page?.screenshot({ path: `${run}/evidence/failure.png` }).catch(() => {});
} finally {
  writeFileSync(`${run}/evidence/neo-model-busy.json`, JSON.stringify(evidence, null, 2));
  rmSync(`${run}/hold`, { force: true });
  await browser.close();
}
if (failure) throw failure;

async function eventually(check, required = true) {
  for (let i = 0; i < 80; i++) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (required) assert.fail(`condition never held: ${check}`);
  return false;
}
