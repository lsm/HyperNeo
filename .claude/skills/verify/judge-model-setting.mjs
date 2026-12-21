import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const [port, run] = process.argv.slice(2);
const log = readFileSync(`${run}/daemon.log`, 'utf8');
assert(log.includes('HyperNeo Test Server') && log.includes(`Database: ${run}/`));
function rpc(name, input = {}) {
  const result = JSON.parse(execFileSync('bun', ['.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: port }, encoding: 'utf8',
  })).reply;
  assert(!result.error, JSON.stringify(result));
  return result;
}
const settings = () => rpc('rpc:state.global.snapshot').settings.settings;
rpc('rpc:providers.create', { params: { providerId: 'anthropic', displayName: 'Anthropic fixture', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 }, credentials: { apiKey: 'sk-devproxy-test-key' } });
const models = rpc('rpc:models.list', { forceRefresh: true }).models.filter((m) => m.provider === 'anthropic');
assert(models.length > 0);
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}) });
const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
try {
  const origin = `http://127.0.0.1:${port}`;
  const pairing = rpc('device.pair.create', { kind: 'human', name: 'Settings proof' });
  assert.equal(pairing.approval, 'approved');
  assert.equal((await page.request.post(`${origin}/pair`, { headers: { origin }, data: { code: pairing.code, name: 'Settings proof' } })).status(), 200);
  await page.goto(`${origin}/settings?tab=models`);
  const card = page.locator('div.rounded-xl').filter({ has: page.getByRole('heading', { name: 'Judge model' }) });
  await card.getByText('Default', { exact: true }).waitFor();
  await page.screenshot({ path: `${run}/evidence/judge-model-after.png`, animations: 'disabled' });
  await card.getByRole('button', { name: 'Change' }).click();
  const picker = card.getByRole('group', { name: 'Judge model', exact: true });
  await picker.waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  await picker.getByText(models[0].display_name, { exact: true }).click();
  await card.getByRole('button', { name: 'Clear' }).waitFor();
  assert.deepEqual(settings().judgeModel, { provider: 'anthropic', model: models[0].id });
  await page.reload();
  await card.getByRole('button', { name: 'Clear' }).click();
  await card.getByText('Default', { exact: true }).waitFor();
  assert.equal(Object.hasOwn(settings(), 'judgeModel'), false);
  await page.reload();
  await card.getByText('Default', { exact: true }).waitFor();
  console.log('judge model settings PASS selected=1 cleared=1 reloads=2');
} finally {
  await browser.close();
}
