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
  const model = catalog.find((entry) => entry.provider === 'anthropic' && (process.env.VERIFY_ANTHROPIC_1M === '1' ? entry.id === `claude-${family}-5-5` : entry.id.includes(family)));
  assert(model, JSON.stringify(catalog));
  return model;
};
const primary = find('opus'), first = find('sonnet'), second = find('haiku');
if (process.env.VERIFY_ANTHROPIC_1M === '1') assert.equal(primary.contextWindow, 1_000_000);
const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({ headless: true, ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}) });
const evidence = { catalog, primary, first, second, observations: [] };
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 }, locale: 'en-US' });
  const origin = `http://127.0.0.1:${port}`;
  const pairing = rpc('device.pair.create', { kind: 'human', name: 'Settings journey browser' });
  assert.equal(
    (await page.request.post(`${origin}/pair`, {
      headers: { origin },
      data: { code: pairing.code, name: 'Settings journey browser' },
    })).status(),
    200
  );
  const beforeOpen = rpc('neo.snapshot').preferences;
  await page.goto(`http://127.0.0.1:${port}/settings?tab=neo`);
  const section = page.getByRole('region', { name: 'Neo models', exact: true });
  await section.getByText('Follows default', { exact: false }).waitFor();
  assert.deepEqual(rpc('neo.snapshot').preferences, beforeOpen);
  evidence.openDidNotWrite = true;
  const ready = async () => {
    await section.getByLabel('Neo model 1 thinking', { exact: true }).waitFor();
    await page.waitForFunction(() => !!document.querySelector('[aria-label=\"Neo model 1 thinking\"]:not(:disabled)'));
  };
  const inlinePicker = (name) => section.getByRole('group', { name, exact: true });
  await section.getByRole('button', { name: 'Choose Neo model', exact: true }).click();
  assert.equal(await page.getByRole('dialog').count(), 0);
  await inlinePicker('Choose Neo model').getByRole('button', { name: first.display_name, exact: true }).click();
  await ready();
  assert.equal(rpc('neo.snapshot').preferences.model, first.id);
  assert.equal(await page.getByLabel(/auto-compact/i).count(), 0);
  evidence.noPercentControls = true;
  const stripped = rpc('neo.preferences.set', { model: first.id, provider: first.provider, thinkingLevel: 'off', autoCompactPercent: 70 });
  assert.equal(stripped.ok, true);
  assert.equal('autoCompactPercent' in stripped.preferences, false);
  assert.equal('autoCompactPercent' in rpc('neo.snapshot').preferences, false);
  evidence.percentNotSaved = true;
  await page.reload();
  await section.getByRole('button', { name: 'Change Neo primary', exact: true }).click();
  assert.equal(await page.getByRole('dialog').count(), 0);
  await inlinePicker('Change Neo primary').getByRole('button', { name: primary.display_name, exact: true }).click();
  await page.getByText(`Switch Neo to ${primary.display_name}?`, { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(rpc('neo.snapshot').preferences.model, first.id);
  await section.getByRole('button', { name: 'Change Neo primary', exact: true }).click();
  await inlinePicker('Change Neo primary').getByRole('button', { name: primary.display_name, exact: true }).click();
  await page.getByText(`Switch Neo to ${primary.display_name}?`, { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  await ready();
  await section.getByLabel('Neo model 1 thinking', { exact: true }).selectOption('high');
  await ready();
  assert.equal(rpc('neo.snapshot').preferences.model, primary.id);
  assert.equal(rpc('neo.snapshot').preferences.thinkingLevel, 'high');
  await page.reload();
  assert.equal(await section.getByLabel('Neo model 1 thinking', { exact: true }).inputValue(), 'high');
  for (const model of [first, second]) {
    await section.getByRole('button', { name: 'Add fallback model', exact: true }).click();
    assert.equal(await page.getByRole('dialog').count(), 0);
    await inlinePicker('Add fallback model').getByRole('button', { name: model.display_name, exact: true }).click();
    await ready();
  }
  await section.getByLabel('Neo model 2 thinking', { exact: true }).selectOption('low');
  await ready();
  await section.getByLabel('Neo model 3 thinking', { exact: true }).selectOption('off');
  await ready();
  await section.getByTitle('Move up', { exact: true }).nth(1).click();
  await ready();
  const expected = { model: primary.id, provider: primary.provider, thinkingLevel: 'high', fallbacks: [
    { model: second.id, provider: second.provider, thinkingLevel: 'off' },
    { model: first.id, provider: first.provider, thinkingLevel: 'low' },
  ] };
  const turnEnd = section.getByLabel('Neo model 1 compact after a turn above', { exact: true });
  const always = section.getByLabel('Neo model 1 always compact at', { exact: true });
  evidence.compactionDefaults = [await turnEnd.getAttribute('placeholder'), await always.getAttribute('placeholder')];
  await always.fill('120');
  await always.blur();
  await section.getByRole('alert').filter({ hasText: 'must be below' }).waitFor();
  await always.fill('400');
  await always.blur();
  await ready();
  await turnEnd.fill('200');
  await turnEnd.blur();
  await ready();
  evidence.saved = rpc('neo.snapshot').preferences;
  assert.deepEqual(evidence.saved.compaction, { turnEndTokens: 200_000, hardLimitTokens: 400_000 });
  for (const key of ['model', 'provider', 'thinkingLevel', 'fallbacks']) assert.deepEqual(evidence.saved[key], expected[key]);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.reload();
    await section.getByLabel('Neo model 1 thinking', { exact: true }).waitFor({ state: 'visible' });
    assert.equal(await section.getByRole('button', { name: 'Save Neo models', exact: true }).count(), 0);
    await section.getByLabel('Neo model 1 thinking', { exact: true }).waitFor();
    assert.equal(await page.getByLabel(/auto-compact/i).count(), 0);
    assert.equal(await turnEnd.inputValue(), '200');
    assert.equal(await always.inputValue(), '400');
    assert.equal(await section.getByLabel('Neo model 1 thinking', { exact: true }).inputValue(), 'high');
    assert.equal(await section.getByLabel('Neo model 2 thinking', { exact: true }).inputValue(), 'off');
    assert.equal(await section.getByLabel('Neo model 3 thinking', { exact: true }).inputValue(), 'low');
    await section.getByTitle('Remove', { exact: true }).first().locator('xpath=ancestor::div[contains(@class,"rounded-lg")][1]').filter({ hasText: second.display_name }).waitFor();
    const overflow = await section.evaluate((element) => [...element.querySelectorAll('select,button,input')].filter((child) => { const box = child.getBoundingClientRect(); return box.x < 0 || box.right > innerWidth + 1; }).map((child) => child.outerHTML));
    assert.deepEqual(overflow, []);
    await page.screenshot({ path: `${run}/evidence/neo-model-settings-${width}.png`, fullPage: true, animations: 'disabled' });
    evidence.observations.push({ width, noPercentControls: true, persistedAfterReload: true, controlsFit: true });
  }
  await section.getByRole('button', { name: 'Clear saved fallbacks', exact: true }).click();
  await ready();
  assert.deepEqual(rpc('neo.snapshot').preferences.fallbacks, []);
  await page.reload();
  await ready();
  assert.equal(await section.getByLabel('Neo model 2 thinking', { exact: true }).count(), 0);
  evidence.disabledAfterReload = true;
  await page.goto(`http://127.0.0.1:${port}/neo`);
  await page.locator('#neo-thought').focus();
  try {
    await page.getByRole('button', { name: 'Model and thinking', exact: true }).click();
  } catch (error) {
    await page.screenshot({ path: `${run}/evidence/neo-model-neo-timeout.png`, fullPage: true });
    evidence.neoTimeoutText = await page.locator('body').innerText();
    throw error;
  }
  await page.getByRole('searchbox', { name: 'Search models' }).waitFor();
  assert.equal(await page.getByRole('link', { name: 'Neo model settings', exact: true }).count(), 0);
  evidence.popoverListsModels = true;
  await page.goto(`http://127.0.0.1:${port}/settings?tab=models`);
  await page.getByRole('heading', { name: 'HyperNeo sessions', exact: true }).waitFor();
  assert.equal(await page.getByRole('region', { name: 'Neo models', exact: true }).count(), 0);
  evidence.ordinaryModelSettingsSeparate = true;
  console.log('PASS: Settings model selection, compaction limits, percentage not saved, reload and ordinary controls.');
} finally {
  writeFileSync(`${run}/evidence/neo-model-settings.json`, JSON.stringify(evidence, null, 2));
  await browser.close();
}
