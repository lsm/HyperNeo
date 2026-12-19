import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readDesktopAppBuild } from '../../../packages/daemon/src/lib/desktop/app-build.ts';
import { dispatchAuditedDesktopCall } from '../../../packages/daemon/src/lib/desktop/call-audit.ts';
import { desktopPayment } from '../../../packages/daemon/src/lib/desktop/opt-in.ts';
import { gatewayFor } from '../../../packages/daemon/src/storage/db-gateway/db-gateway.ts';
import { neoMatterInputWrites } from '../../../packages/daemon/src/storage/repositories/neo-matter-input-worker.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const [dataDir, pid, windowId] = process.argv.slice(2);
assert.equal(dataDir, process.env.HOME);
assert.match(dataDir, /\/dh-[^/]+$/);
assert.equal(process.env.NODE_ENV, 'test');
writeFileSync(join(dataDir, 'runtime.json'), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));

const app = 'com.apple.finder';
const db = new Database(':memory:');
db.exec('CREATE TABLE neo_matters(id TEXT, desktop_apps TEXT)');
const entries = JSON.stringify([
  { bundleId: app, name: 'Finder', seen: 'all' },
  { bundleId: 'com.apple.dock', name: 'Dock', seen: 'all' },
]);
for (const id of ['m1', 'm2']) db.prepare('INSERT INTO neo_matters VALUES(?, ?)').run(id, entries);
const record = ({ matter, bundles }: { matter: string; bundles: string[] }) =>
  gatewayFor(db).call(neoMatterInputWrites, 'markMatterPaymentSeen', matter, bundles);
const stored = (matter: string) =>
  (db.prepare('SELECT desktop_apps AS apps FROM neo_matters WHERE id = ?').get(matter) as { apps: string })
    .apps;
const seenIn = (matter: string) =>
  (JSON.parse(stored(matter)) as { bundleId: string; paymentSeen?: true }[])
    .filter((entry) => entry.paymentSeen)
    .map((entry) => entry.bundleId);

const card = { elements: [{ role: 'AXTextField', label: 'Card number', walk_order: 1 }] };
const plain = { elements: [{ role: 'AXButton', label: 'Next', walk_order: 1 }] };
const window = { pid: Number(pid), window_id: Number(windowId) };
let clicks = 0;
async function step(name: string, matter: string, tool: string, tree: object) {
  const row = { worker: 'worker-a', id: 'todo', title: 'Fixture', named: null, active: 1, matter, askApps: stored(matter) };
  const reply = await dispatchAuditedDesktopCall(
    dataDir,
    {
      worker: 'worker-a',
      workDir: join(dataDir, 'work'),
      apps: [app],
      todo: 'todo',
      todos: ['todo'],
      tool,
      arguments: tool === 'click' ? window : { ...window, fixture_tree: tree },
      payment: desktopPayment(row, record),
    },
    async () => {}
  );
  assert.equal(reply.dispatched, true, `${name}: ${JSON.stringify(reply)}`);
  if (tool === 'click') clicks++;
  const reported = reply.payment_seen === true;
  console.log(`${name}: reported=${reported} recorded=[${seenIn(matter).join(',')}]`);
  return reported;
}

const build = await readDesktopAppBuild(dataDir);
assert(build?.features.includes('paymentSeen'), JSON.stringify(build));
console.log(`host features: ${build.features.join(',')}`);
assert.equal(await step('m1 plain page', 'm1', 'get_window_state', plain), false);
assert.deepEqual(seenIn('m1'), []);
assert.equal(await step('m1 card field', 'm1', 'get_window_state', card), true);
assert.deepEqual(seenIn('m1'), [app]);
assert.equal(await step('m1 click on a later page', 'm1', 'click', plain), true);
assert.equal(await step('m2 plain page', 'm2', 'get_window_state', plain), false);
assert.deepEqual(seenIn('m2'), []);
console.log(`sent=${clicks}`);
