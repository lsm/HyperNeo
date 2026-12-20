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
await act('another site, step by step', 'click', { element_token: 's00000001:2' }, undefined, true);
console.log(`sent=${sent} refused=${refused}`);
