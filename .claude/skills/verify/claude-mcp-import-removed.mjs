import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const [port, run] = process.argv.slice(2);
assert(port && run && port !== '8399');
assert(process.env.PAIR_CODE, 'PAIR_CODE is required');
const { chromium } = createRequire(import.meta.url)('playwright');
const rpc = (name, input = {}) =>
  JSON.parse(
    execFileSync(
      'bun',
      [fileURLToPath(new URL('rpc.ts', import.meta.url)), `rpc:${name}`, JSON.stringify(input)],
      { encoding: 'utf8' }
    )
  ).reply;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const seen = {};
const workspace = `${run}/ws`;
const file = `${workspace}/.mcp.json`;
const stdio = {
  sourceType: 'stdio',
  command: process.execPath,
  args: [fileURLToPath(new URL('claude-mcp-stdio.mjs', import.meta.url))],
  enabled: true,
};

rpc('providers.create', {
  params: {
    providerId: 'anthropic',
    displayName: 'Anthropic (dev proxy)',
    kind: 'built_in',
    authType: 'api_key',
    isEnabled: true,
    isDefault: true,
    sortOrder: 0,
  },
  credentials: { apiKey: 'sk-devproxy-test-key' },
});
writeFileSync(file, JSON.stringify({ mcpServers: { 'from-claude': { command: 'never-run' } } }));
rpc('space.create', { name: 'Proof', workspacePath: workspace });
rpc('mcp.registry.create', { ...stdio, name: 'kept', source: 'imported', sourcePath: file });
rpc('mcp.registry.create', { ...stdio, name: 'by-hand' });

rpc('workspace.add', { path: workspace });
seen.names = rpc('mcp.registry.list').servers.map((server) => server.name);
seen.refresh = rpc('mcp.imports.refresh', { workspacePath: workspace });

const created = rpc('session.create', {
  workspacePath: workspace,
  config: { model: 'haiku', provider: 'anthropic', thinkingLevel: 'off' },
});
const { sessionId } = created;
assert(sessionId, JSON.stringify(created));
rpc('message.send', { sessionId, content: 'hello' });
for (let i = 0; i < 60; i++) {
  seen.inventory = rpc('session.getToolInventory', { sessionId });
  const connected = (seen.inventory.mcpServers ?? []).filter((server) => server.status === 'connected');
  if (['kept', 'by-hand'].every((name) => connected.some((server) => server.name === name))) break;
  await sleep(1000);
}
assert(seen.inventory.mcpServers, JSON.stringify(seen));

const browser = await chromium.launch({
  headless: true,
  executablePath:
    process.env.VERIFY_BROWSER ||
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
});
try {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  const base = `http://127.0.0.1:${port}`;
  await page.goto(`${base}/pair#${process.env.PAIR_CODE}`);
  await page.getByLabel('Name for this browser').fill('Import check');
  await page.getByRole('button', { name: 'Pair this browser' }).click();
  await page.getByText('This browser is paired.').waitFor({ timeout: 10000 });
  await page.goto(`${base}/space/proof/configure/tools`);
  await page.getByTestId('space-mcp-entry-kept').waitFor({ timeout: 20000 });
  seen.refreshButtons = await page.getByRole('button', { name: 'Refresh imports' }).count();
  seen.manualRow = await page.getByTestId('space-mcp-entry-by-hand').count();
  await page.screenshot({ path: `${run}/evidence/space-tools.png` });
} finally {
  await browser.close();
  writeFileSync(`${run}/evidence/claude-mcp-import.json`, JSON.stringify(seen, null, 2));
  console.log(JSON.stringify(seen));
}

assert(!seen.names.some((name) => name.endsWith('from-claude')), 'workspace.add imported a server');
assert(seen.refresh.error, 'mcp.imports.refresh still answers');
assert.equal(seen.refreshButtons, 0);
assert.equal(seen.manualRow, 1);
for (const name of ['kept', 'by-hand'])
  assert(
    seen.inventory.mcpServers.some((s) => s.name === name && s.status === 'connected'),
    `${name} is not connected in a new session`
  );
console.log('PASS');
