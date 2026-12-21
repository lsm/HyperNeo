import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const [port, run] = process.argv.slice(2);
assert(port && run && port !== '8399');
const log = readFileSync(`${run}/daemon.log`, 'utf8');
assert(log.includes('HyperNeo Test Server') && log.includes(`Database: ${run}/`));
const mockPort = process.env.VERIFY_MOCK_PORT;
assert(mockPort, 'VERIFY_MOCK_PORT is required');
function rpc(name, input = {}) {
  const result = JSON.parse(
    execFileSync('bun', ['.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], {
      env: { ...process.env, VERIFY_PORT: port },
      encoding: 'utf8',
    })
  ).reply;
  assert(!result.error, JSON.stringify(result));
  return result;
}
const settings = () => rpc('rpc:state.global.snapshot').settings.settings;
assert(
  rpc('rpc:providers.create', {
    params: {
      providerId: 'anthropic',
      displayName: 'Anthropic fixture',
      kind: 'built_in',
      authType: 'api_key',
      isEnabled: true,
      isDefault: true,
      sortOrder: 0,
    },
    credentials: { apiKey: 'sk-devproxy-test-key' },
  }).success
);
for (const [id, type] of [
  ['desk-node', 'anthropic-messages'],
  ['eyes-off', 'openai-chat'],
])
  rpc('rpc:customEndpoints.add', {
    endpoint: {
      id,
      name: id,
      type,
      baseUrl: `http://127.0.0.1:${mockPort}`,
      models: [{ id, name: id }],
    },
  });
const catalog = rpc('rpc:models.list', { forceRefresh: true }).models;
const flag = (provider, id) =>
  catalog.find((model) => model.provider === provider && model.id === id)?.desktopControlEligible;
const anthropic = catalog.filter((model) => model.provider === 'anthropic');
assert(anthropic.length >= 2, JSON.stringify(catalog));
assert(
  anthropic.every((model) => model.desktopControlEligible === true),
  JSON.stringify(anthropic)
);
assert.equal(flag('custom:desk-node', 'desk-node'), true, JSON.stringify(catalog));
assert.equal(flag('custom:eyes-off', 'eyes-off'), false, JSON.stringify(catalog));
assert.equal(settings().desktopControlModels, undefined);
const [first, second] = anthropic;
const entry = (provider, model, thinkingLevel) => ({
  model,
  provider,
  ...(thinkingLevel ? { thinkingLevel } : {}),
});
const evidence = { catalog: catalog.map(({ provider, id, desktopControlEligible }) => ({ provider, id, desktopControlEligible })), steps: [] };

const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({
  headless: true,
  ...(process.env.VERIFY_BROWSER ? { executablePath: process.env.VERIFY_BROWSER } : {}),
});
const page = await browser.newPage({ viewport: { width: 1280, height: 1000 }, locale: 'en-US' });
const card = page.getByRole('group', { name: 'Desktop Control Models' });
const saved = async (wanted) => {
  for (let i = 0; i < 40; i++) {
    if (JSON.stringify(settings().desktopControlModels) === JSON.stringify(wanted)) break;
    await page.waitForTimeout(100);
  }
  assert.deepEqual(settings().desktopControlModels, wanted);
  evidence.steps.push(wanted);
};
const openCard = async () => {
  await page.getByText('Advanced', { exact: true }).click();
  await card.waitFor();
  await card.getByRole('button', { name: 'Add Desktop Control Model' }).waitFor();
  await card.scrollIntoViewIfNeeded();
};
const shot = (name) =>
  page.screenshot({ path: `${run}/evidence/${name}.png`, animations: 'disabled' });
try {
  const sent = [];
  page.on('websocket', (socket) =>
    socket.on('framesent', (frame) => {
      if (String(frame.payload).includes('settings.global.update')) sent.push(String(frame.payload));
    })
  );
  const origin = `http://127.0.0.1:${port}`;
  const pairing = rpc('device.pair.create', { kind: 'human', name: 'Desktop models browser' });
  assert.equal(pairing.approval, 'approved');
  const paired = await page.request.post(`${origin}/pair`, {
    headers: { origin },
    data: { code: pairing.code, name: 'Desktop models browser' },
  });
  assert.equal(paired.status(), 200);
  await page.goto(`${origin}/settings?tab=models`);
  await openCard();
  const headings = await page.locator('details h4').allInnerTexts();
  assert.deepEqual(headings, [
    'Default Fallback Chain',
    'Desktop Control Models',
    'Model-Specific Overrides',
  ]);
  await card.getByText('No desktop control models configured.').waitFor();
  await card.getByText('Current default-model and fallback behavior is preserved.').waitFor();
  assert.deepEqual(sent, [], 'opening Settings must not write');
  await shot('desktop-models-empty-1280');

  await card.getByRole('button', { name: 'Add Desktop Control Model' }).click();
  const picker = card.getByRole('group', { name: 'Add Desktop Control Model', exact: true });
  await picker.waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0, 'the picker opens inside the card');
  assert.equal(await picker.getByText('eyes-off', { exact: true }).count(), 0);
  const node = picker.getByRole('button', { name: /desk-node/ });
  assert.equal(await node.isDisabled(), true, 'eligible but unavailable stays visible and disabled');
  await shot('desktop-models-picker-1280');
  await picker.getByText(first.display_name, { exact: true }).click();
  await saved([entry('anthropic', first.id)]);

  await card.getByRole('button', { name: 'Add Desktop Control Model' }).click();
  await picker.waitFor();
  assert.equal(await picker.getByText(first.display_name, { exact: true }).count(), 0);
  await picker.getByText(second.display_name, { exact: true }).click();
  await saved([entry('anthropic', first.id), entry('anthropic', second.id)]);

  await card.getByTitle('Move down').first().click();
  await saved([entry('anthropic', second.id), entry('anthropic', first.id)]);
  await card.getByLabel('Desktop model 2 thinking', { exact: true }).selectOption('medium');
  const wanted = [entry('anthropic', second.id), entry('anthropic', first.id, 'medium')];
  await saved(wanted);

  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.reload();
    await openCard();
    const names = await card.locator('.text-sm.text-fg-soft').allInnerTexts();
    assert.deepEqual(names, [second.display_name, first.display_name]);
    assert.equal(
      await card.getByLabel('Desktop model 2 thinking', { exact: true }).inputValue(),
      'medium'
    );
    const box = await card.boundingBox();
    assert(box && box.x >= 0 && box.x + box.width <= width + 1, JSON.stringify(box));
    await shot(`desktop-models-list-${width}`);
  }
  assert.deepEqual(settings().desktopControlModels, wanted);

  await card.getByTitle('Remove').first().click();
  await saved([entry('anthropic', first.id, 'medium')]);
  await card.getByTitle('Remove').first().click();
  await saved([]);
  await card.getByText('No desktop control models configured.').waitFor();
  evidence.writes = sent.length;
  writeFileSync(
    `${run}/evidence/desktop-control-models-settings.json`,
    JSON.stringify(evidence, null, 2)
  );
  console.log(
    `desktop control models settings PASS writes=${sent.length} screenshots=4 final=[]`
  );
} catch (error) {
  await page.screenshot({ path: `${run}/evidence/desktop-models-failure.png`, fullPage: true });
  writeFileSync(`${run}/evidence/desktop-models-failure.txt`, await page.locator('body').innerText());
  throw error;
} finally {
  await browser.close();
}
