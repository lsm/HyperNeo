import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const run = process.argv.at(-1)!;
const entry = join(run, 'approval-card.ts');
const approval = 'Claude Desktop is waiting for archive approval.';
const failure = 'Claude Desktop has no free slot for this session.';
writeFileSync(entry, `
import { h, render } from ${JSON.stringify(resolve('packages/web/node_modules/preact/dist/preact.module.js'))};
import { NeoPublicationSession } from ${JSON.stringify(resolve('packages/web/src/neo/NeoPublicationSession.tsx'))};
import { connectionManager } from ${JSON.stringify(resolve('packages/web/src/lib/connection-manager.ts'))};
const ref = { id: 'worker', adapter: 'claude-desktop' };
const source = { ...ref, name: 'Approval worker', label: 'Approval worker', link: null, provider: 'Claude' };
let listener;
const prior = new URLSearchParams(location.search);
let next = { ...source, remoteControl: prior.get('state'), remoteControlDetail: prior.get('detail') };
window.open = () => null;
connectionManager.getHub = async () => ({
  request: async (_, { name }) => name === 'neo.session.follow'
    ? { ok: false, reason: 'session_unavailable', detail: ${JSON.stringify(approval)} }
    : next,
  onEvent(_, callback) { listener = callback; return () => {}; },
  onConnection() { return () => {}; },
});
window.recover = (remoteControl, remoteControlDetail) => {
  next = { ...source, remoteControl, remoteControlDetail };
  listener(ref);
};
render(h(NeoPublicationSession, { session: ref, onOpen() {} }), document.body);
`);
const bundle = await Bun.build({ entrypoints: [entry], target: 'browser', tsconfig: 'packages/web/tsconfig.json' });
assert(bundle.success, bundle.logs.map(String).join('\n'));
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(req) {
    if (new URL(req.url).pathname === '/fixture.js')
      return new Response(bundle.outputs[0], { headers: { 'Content-Type': 'text/javascript' } });
    return new Response('<!doctype html><meta charset="utf-8"><body><script type="module" src="/fixture.js"></script>', {
      headers: { 'Content-Type': 'text/html' },
    });
  },
});
const browser = await chromium.launch({ executablePath: process.env.VERIFY_BROWSER });
try {
  for (const [state, detail] of [['on', undefined], ['refused', failure]]) {
    const page = await browser.newPage();
    try {
      const url = new URL(server.url);
      url.searchParams.set('state', state);
      if (detail) url.searchParams.set('detail', detail);
      await page.goto(url.href);
      const button = page.getByRole('button', { name: 'Open session: Approval worker' });
      await button.click({ timeout: 5_000 });
      await page.getByText(approval, { exact: true }).waitFor({ timeout: 5_000 });
      await page.evaluate(([state, detail]) => window.recover(state, detail), [state, detail]);
      await page.getByText(approval, { exact: true }).waitFor({ state: 'hidden', timeout: 5_000 });
      if (detail) await page.getByText(detail, { exact: true }).waitFor({ timeout: 5_000 });
      console.log(JSON.stringify({ state, staleApproval: false, currentDetail: detail ?? null }));
    } finally {
      await page.close();
    }
  }
} finally {
  server.stop(true);
  await browser.close();
}
