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
      row(9, 'AXButton', 'Submit', 'https://other.example', { x: 500, y: 340, w: 100, h: 20 }),
      row(10, 'AXButton', 'Submit', 'https://account.example.org', { x: 500, y: 380, w: 100, h: 20 }),
      row(11, 'AXButton', 'Submit', 'https://bob.github.io', { x: 500, y: 420, w: 100, h: 20 }),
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
async function act(
  name: string,
  tool: string,
  args: object,
  grant: object | undefined,
  expected: boolean,
  reason = 'site_not_approved'
) {
  const request = { ...base, callId: name, tool, arguments: { ...window, session, ...args }, taskGrant: grant };
  const reply = await dispatchDesktopCall(dataDir, request as Request);
  assert.equal(reply.dispatched, expected, `${name}: ${JSON.stringify(reply)}`);
  if (!expected) assert.equal(reply.reason, reason, name);
  console.log(`${name}: ${expected ? 'sent' : `not sent (${reply.reason})`}`);
  if (!expected) refused++;
  else if (tool === 'click') sent++;
}

await act('a button on the listed site', 'click', { element_token: 's00000001:1' }, taskGrant, true);
await act('an ordinary button on another site', 'click', { element_token: 's00000001:2' }, taskGrant, true);
await act('a submit on another site', 'click', { element_token: 's00000001:9' }, taskGrant, false);
await act('a submit on a subdomain of the listed site', 'click', { element_token: 's00000001:10' }, taskGrant, true);
const shared = { 'com.apple.finder': ['https://alice.github.io'] };
await act('a submit on another owner of a shared suffix', 'click', { element_token: 's00000001:11' }, shared, false);
await act('a focus in the payment frame', 'click', { x: 500, y: 720, action: 'focus' }, taskGrant, true);
const elsewhere = { 'com.apple.finder': ['https://elsewhere.example'] };
await act('a focus on an unlisted page', 'click', { x: 500, y: 720, action: 'focus' }, elsewhere, true);
await act('typing in the payment frame', 'type_text', { text: 'hello' }, taskGrant, false);
await act("an extension's popup on the listed page", 'click', { element_token: 's00000001:5' }, taskGrant, true);
await act('a popup the page made itself', 'click', { element_token: 's00000001:7' }, taskGrant, false);
await act('an arrow key in the payment frame', 'press_key', { key: 'down' }, taskGrant, true);
await act('another site, step by step', 'click', { element_token: 's00000001:9' }, undefined, true);

const unfocused = (...origins: string[]) =>
  writeFileSync(
    join(workDir, 'site-page'),
    JSON.stringify({
      screenshot_frame_valid: true,
      observations: [],
      elements: origins.map((origin, at) => row(at + 1, 'AXWebArea', '', origin, { x: 0, y: 0, w: 800, h: 600 })),
    })
  );
const choice = { x: 200, y: 540, w: 200, h: 30 };
writeFileSync(
  join(workDir, 'site-page'),
  JSON.stringify({
    screenshot_frame_valid: true,
    observations: [],
    elements: [row(1, 'AXPopUpButton', 'State', 'https://other.example', choice, { focused: true })],
  })
);
await act('a dropdown on another site', 'click', { element_token: 's00000001:1' }, taskGrant, false);
await act('an arrow key on that dropdown', 'press_key', { key: 'down' }, taskGrant, false);
await act('Tab away from it', 'press_key', { key: 'tab' }, taskGrant, true);
const unlisted = (role: string, focused: boolean, partial = false, label = 'State', area = 'https://other.example') =>
  writeFileSync(
    join(workDir, 'site-page'),
    JSON.stringify({
      screenshot_frame_valid: true,
      observations: [],
      truncated: partial,
      elements: [
        row(1, 'AXWebArea', '', area, { x: 0, y: 0, w: 800, h: 600 }),
        row(2, role, label, 'https://other.example', choice, { focused }),
      ],
    })
  );
unlisted('AXComboBox', true);
await act('an arrow key on a combo box there', 'press_key', { key: 'down' }, taskGrant, false);
await act('a click on that combo box', 'click', { element_token: 's00000001:2' }, taskGrant, false);
unlisted('AXButton', false, false, 'Log out');
await act('a Log out button there', 'click', { element_token: 's00000001:2' }, taskGrant, false);
unlisted('AXButton', false, false, '');
await act('a button without a name there', 'click', { element_token: 's00000001:2' }, taskGrant, false);
unlisted('AXPopUpButton', false);
await act('an arrow key, focus unknown, with a dropdown', 'press_key', { key: 'down' }, taskGrant, false, 'focus_unknown');
unlisted('AXLink', false);
await act('an arrow key, focus unknown, nothing to choose', 'press_key', { key: 'down' }, taskGrant, true);
unlisted('AXLink', false, true);
await act('an arrow key, focus unknown, page partly read', 'press_key', { key: 'down' }, taskGrant, false, 'focus_unknown');
unfocused('https://example.org');
await act('typing with an unknown focus, all listed', 'type_text', { text: 'hello' }, taskGrant, true);
unfocused('https://example.org', 'https://ads.example');
await act('typing with an unknown focus, one unlisted', 'type_text', { text: 'hello' }, taskGrant, false, 'focus_unknown');
unlisted('AXTextField', false, false, 'Card number', 'https://example.org');
await act('typing with an unknown focus, one unlisted field', 'type_text', { text: 'hello' }, taskGrant, false, 'focus_unknown');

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
await pay('an approved payment on a subdomain', 'https://pay.example.org', false);
await pay('an approved payment on a third site', 'https://pay.example', false);
console.log(`sent=${sent} refused=${refused}`);
