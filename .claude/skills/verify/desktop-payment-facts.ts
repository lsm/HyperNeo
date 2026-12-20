import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readDesktopAppBuild } from '../../../packages/daemon/src/lib/desktop/app-build.ts';
import { dispatchDesktopCall } from '../../../packages/daemon/src/lib/desktop/host-dispatch.ts';

const [dataDir, pid, windowId] = process.argv.slice(2);
assert.equal(dataDir, process.env.HOME);
assert.match(dataDir, /\/dh-[^/]+$/);
assert.equal(process.env.NODE_ENV, 'test');
writeFileSync(join(dataDir, 'runtime.json'), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
const workDir = join(dataDir, 'work');
const window = { pid: Number(pid), window_id: Number(windowId) };
const session = 'hyperneo-approval-proof';
const facts = {
  address: 'https://example.org?form=1#details',
  button: ['AXButton', 'confirm'],
  amount: ['42.00', '$'],
  numbers: [],
  payee: [],
  method: [],
  choices: [],
};
const base = { worker: 'worker-a', workDir, apps: ['com.apple.finder'], todo: 'todo', todos: ['todo'] };
type Request = Parameters<typeof dispatchDesktopCall>[1];

const build = await readDesktopAppBuild(dataDir);
assert(build?.features.includes('paymentFacts'), JSON.stringify(build));
console.log(`host features: ${build.features.join(',')}`);
writeFileSync(join(workDir, 'payment-page'), '');

let sent = 0;
let refused = 0;
async function press(name: string, change: string, shown: object, expected: boolean) {
  writeFileSync(join(workDir, 'click-revision'), change);
  const read = await dispatchDesktopCall(dataDir, {
    ...base,
    callId: `read-${name}`,
    tool: 'get_window_state',
    arguments: { ...window, session, tree_format: 'elements', max_elements: 600 },
  });
  const tree = (read.structuredContent ?? {}) as { ui_tree_revision: number; elements: { element_token: string }[] };
  const request = {
    ...base,
    callId: `click-${name}`,
    tool: 'click',
    arguments: { ...window, session, ui_tree_revision: tree.ui_tree_revision, element_token: tree.elements[0].element_token },
    approvedCard: 'card',
    cardKind: 'payment',
    cardCompare: 'view',
    paymentFacts: shown,
  };
  const reply = await dispatchDesktopCall(dataDir, request as Request);
  assert.equal(reply.dispatched, expected, `${name}: ${JSON.stringify(reply)}`);
  if (!expected) assert.equal(reply.reason, 'payment_changed', name);
  console.log(`${name}: ${expected ? 'sent' : `not sent (${reply.reason})`}`);
  if (expected) sent++;
  else refused++;
}

await press('the page still shows the approved payment', '', facts, true);
await press('other text changes before the press', 'context', facts, true);
await press('the amount due changes before the press', 'amount', facts, false);
await press('the card named another payee', '', { ...facts, payee: ['acme'] }, false);
await press('the card named another address', '', { ...facts, address: 'https://example.org' }, false);
console.log(`sent=${sent} refused=${refused}`);
