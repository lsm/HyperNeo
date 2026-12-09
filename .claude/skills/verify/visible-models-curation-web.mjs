import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const [port, evidence] = process.argv.slice(2);
assert(port && port !== '8399' && evidence && process.env.PAIR_CODE);
const { chromium } = createRequire(import.meta.url)('playwright');
const base = `http://127.0.0.1:${port}`;
const rpc = (name, input = {}) => {
  const reply = JSON.parse(
    execFileSync('bun', ['.claude/skills/verify/rpc.ts', name, JSON.stringify(input)], {
      env: { ...process.env, VERIFY_PORT: port },
      encoding: 'utf8',
    })
  ).reply;
  assert(!reply.error, JSON.stringify(reply));
  return reply;
};
const seeded = ['model-a', 'model-b', 'model-c'];
const created = rpc('rpc:providers.create', {
  params: {
    providerId: 'anthropic',
    displayName: 'Curation fixture',
    kind: 'built_in',
    authType: 'api_key',
    isEnabled: true,
    isDefault: true,
    sortOrder: 0,
    configJson: JSON.stringify({ models: seeded.map((id) => ({ id, name: `Name ${id}` })) }),
  },
  credentials: { apiKey: 'sk-devproxy-test-key' },
}).provider;
const stored = () => {
  const provider = rpc('rpc:providers.list', { forSettings: true }).providers.find(
    (p) => p.id === created.id
  );
  return JSON.parse(provider.configJson).models;
};

const browser = await chromium.launch({ headless: true, executablePath: process.env.VERIFY_BROWSER });
try {
  const pairing = await browser.newContext();
  const response = await pairing.request.post(`${base}/pair`, {
    headers: { origin: base },
    data: { code: process.env.PAIR_CODE, name: 'Synthetic browser' },
  });
  assert.equal(response.status(), 200);
  const storageState = await pairing.storageState();
  await pairing.close();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, storageState });
  const page = await context.newPage();
  await page.goto(`${base}/settings?tab=providers`);
  await page.getByText('Curation fixture').click({ timeout: 30000 });
  const panel = page.getByTestId('visible-models-panel');
  const box = (id) => panel.locator('label', { hasText: id }).locator('input[type=checkbox]');
  await panel.getByText('3 of 3 visible.').waitFor();

  await box('model-b').uncheck();
  await panel.getByRole('button', { name: 'Save curation' }).click();
  let models = stored();
  for (let i = 0; i < 20 && models.length !== 2; i++) {
    await page.waitForTimeout(250);
    models = stored();
  }
  assert.deepEqual(models, [
    { id: 'model-a', name: 'Name model-a' },
    { id: 'model-c', name: 'Name model-c' },
  ]);
  await page.screenshot({ path: `${evidence}/visible-models-saved.png`, fullPage: true });

  await box('model-a').uncheck();
  await box('model-c').uncheck();
  const dialogs = [];
  page.once('dialog', (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });
  await panel.getByRole('button', { name: 'Save curation' }).click();
  await page.waitForTimeout(500);
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0], /no models selected/);
  assert.equal(stored().length, 2);

  page.once('dialog', (dialog) => {
    dialogs.push(dialog.message());
    void dialog.accept();
  });
  await panel.getByRole('button', { name: 'Save curation' }).click();
  for (let i = 0; i < 20 && stored().length !== 0; i++) await page.waitForTimeout(250);
  assert.equal(dialogs.length, 2);
  assert.deepEqual(stored(), []);
  await page.screenshot({ path: `${evidence}/visible-models-empty.png`, fullPage: true });
  await context.close();
  console.log(
    JSON.stringify({ savedSubset: 2, emptyDismissedKept: true, emptyConfirmedSaved: true, screenshots: 2 })
  );
} finally {
  await browser.close();
}
