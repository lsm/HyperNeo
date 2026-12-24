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
const session = 'hyperneo-site-proof';
const base = { worker: 'worker-a', workDir, apps: ['com.apple.finder'], todo: 'todo', todos: ['todo'] };
const taskGrant = { 'com.apple.finder': ['https://example.org'] };
type Request = Parameters<typeof dispatchDesktopCall>[1];

const build = await readDesktopAppBuild(dataDir);
assert(build?.features.includes('taskGrant'), JSON.stringify(build));
console.log(`host features: ${build.features.join(',')}`);

const row = (at: number, role: string, label: string, origin: string, frame: object, extra = {}) => ({
  role,
  label,
  walk_order: at,
  element_token: `s00000001:${at}`,
  in_web_content: true,
  web_origin: origin,
  frame,
  ...extra,
});
const frame = (at: number, parent: number, url: string) => ({
  role: 'AXWebArea',
  url,
  walk_order: at,
  element_token: `s00000001:${at}`,
  element_index: at,
  parent_index: parent,
  in_web_content: true,
});
const popup = (at: number, parent: number, box: object) => ({
  ...row(at, 'AXButton', 'Use passkey', '', box),
  web_origin: undefined,
  element_index: at,
  parent_index: parent,
});
writeFileSync(
  join(workDir, 'site-page'),
  JSON.stringify({
    screenshot_scale: 2,
    screenshot_frame_valid: true,
    window_bounds: { x: 100, y: 50, width: 800, height: 600 },
    observations: [],
    elements: [
      row(1, 'AXButton', 'Continue', 'https://example.org', { x: 200, y: 130, w: 200, h: 30 }),
      row(2, 'AXButton', 'Continue', 'https://other.example', { x: 500, y: 300, w: 100, h: 20 }),
      row(3, 'AXTextField', 'Card number', 'https://pay.example', { x: 200, y: 400, w: 500, h: 30 }, { focused: true }),
      { ...frame(8, 0, 'https://example.org/'), web_origin: 'https://example.org' },
      frame(4, 8, 'moz-extension://0f1e/menu.html'),
      popup(5, 4, { x: 200, y: 460, w: 200, h: 30 }),
      frame(6, 8, 'data:text/html,popup'),
      popup(7, 6, { x: 200, y: 500, w: 200, h: 30 }),
    ],
  })
);

let sent = 0;
let refused = 0;
async function act(name: string, tool: string, args: object, grant: object | undefined, expected: boolean) {
  const request = { ...base, callId: name, tool, arguments: { ...window, session, ...args }, taskGrant: grant };
  const reply = await dispatchDesktopCall(dataDir, request as Request);
  assert.equal(reply.dispatched, expected, `${name}: ${JSON.stringify(reply)}`);
  if (!expected) assert.equal(reply.reason, 'site_not_approved', name);
  console.log(`${name}: ${expected ? 'sent' : `not sent (${reply.reason})`}`);
  if (expected) sent++;
  else refused++;
}

await act('a button on the listed site', 'click', { element_token: 's00000001:1' }, taskGrant, true);
await act('a button on another site', 'click', { element_token: 's00000001:2' }, taskGrant, false);
await act('a click in the payment frame', 'click', { element_token: 's00000001:3' }, taskGrant, false);
await act('a focus in the payment frame', 'click', { x: 500, y: 720, action: 'focus' }, taskGrant, true);
await act('typing in the payment frame', 'type_text', { text: 'hello' }, taskGrant, false);
await act("an extension's popup on the listed page", 'click', { element_token: 's00000001:5' }, taskGrant, true);
await act('a popup the page made itself', 'click', { element_token: 's00000001:7' }, taskGrant, false);
await act('another site, step by step', 'click', { element_token: 's00000001:2' }, undefined, true);

const facts = {
  address: 'https://example.org?form=1#details',
  button: ['AXButton', 'confirm'],
  amount: ['42.00', '$'],
  numbers: [],
  payee: [],
  method: [],
  choices: [],
};
writeFileSync(join(workDir, 'click-revision'), '');
writeFileSync(join(workDir, 'payment-page'), '');
async function pay(name: string, origin: string, expected: boolean) {
  const button = row(1, 'AXButton', 'Confirm', origin, { x: 110, y: 70, w: 80, h: 30 }, { element_token: 's00000001:0' });
  const page = { screenshot_frame_valid: true, observations: [], elements: [button] };
  writeFileSync(join(workDir, 'site-page'), JSON.stringify(page));
  const approval = 'hyperneo-approval-proof';
  const read = await dispatchDesktopCall(dataDir, {
    ...base,
    callId: `read-${name}`,
    tool: 'get_window_state',
    arguments: { ...window, session: approval, tree_format: 'elements', max_elements: 600 },
  });
  const tree = (read.structuredContent ?? {}) as { ui_tree_revision: number; elements: { element_token: string }[] };
  const args = { ui_tree_revision: tree.ui_tree_revision, element_token: tree.elements[0].element_token };
  const request = {
    ...base,
    callId: name,
    tool: 'click',
    arguments: { ...window, session: approval, ...args },
    approvedCard: 'card',
    cardKind: 'payment',
    cardCompare: 'view',
    paymentFacts: facts,
    taskGrant: { 'com.apple.finder': ['https://shop.example'] },
  };
  const reply = await dispatchDesktopCall(dataDir, request as Request);
  assert.equal(reply.dispatched, expected, `${name}: ${JSON.stringify(reply)}`);
  if (!expected) assert.equal(reply.reason, 'site_not_approved', name);
  console.log(`${name}: ${expected ? 'sent' : `not sent (${reply.reason})`}`);
  if (expected) sent++;
  else refused++;
}
await pay('an approved payment on its own unlisted site', 'https://example.org', true);
await pay('an approved payment on a third site', 'https://pay.example', false);
console.log(`sent=${sent} refused=${refused}`);
