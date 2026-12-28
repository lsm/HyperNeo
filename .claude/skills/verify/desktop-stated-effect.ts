import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import { readDesktopAppBuild } from '../../../packages/daemon/src/lib/desktop/app-build.ts';
import { createDesktopCallOperation } from '../../../packages/daemon/src/lib/desktop/call-operation.ts';
import { createOperationMcpServer } from '../../../packages/daemon/src/lib/operations/mcp-server.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { createTables } from '../../../packages/daemon/src/storage/schema/index.ts';
import { runMigrations } from '../../../packages/daemon/src/storage/schema/migrations.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const [dataDir, pid, windowId] = process.argv.slice(2);
assert.equal(dataDir, process.env.HOME);
assert.match(dataDir, /\/dh-[^/]+$/);
assert.equal(process.env.NODE_ENV, 'test');
writeFileSync(join(dataDir, 'runtime.json'), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
assert((await readDesktopAppBuild(dataDir))?.features.includes('commitmentGate'), 'the host advertises commitmentGate');
const workDir = join(dataDir, 'work');
const site = 'https://example.org';
const show = (label: string, role: string) => {
  const control = {
    role,
    label,
    walk_order: 1,
    element_token: 's00000001:1',
    in_web_content: true,
    web_origin: site,
    frame: { x: 200, y: 130, w: 200, h: 30 },
  };
  const page = JSON.stringify({ located: 1, observations: [], elements: [control] });
  writeFileSync(join(workDir, 'approval.json'), page);
};

const db = new Database(':memory:');
runMigrations(db, () => {});
createTables(db);
const app = { bundleId: 'com.apple.finder', name: 'Finder' };
const store = new NeoAskTodoRepository(db);
store.openMatter({ id: 'matter', sessionId: 'neo:proof', projectId: null, originMessageId: null, title: 'Form', request: 'Send the form', createdAt: 1 });
db.prepare('UPDATE neo_matters SET desktop_apps = ?').run(JSON.stringify([{ ...app, seen: 'all', inputs: 'task' }]));
store.addTodo('todo', 'matter', { title: 'Form', doneWhen: 'Sent', check: null, instruction: null, named: { desktopControl: true }, approvedAt: 1, desktopScope: [app] }, 1);
db.prepare("UPDATE neo_todos SET state = 'doing'").run();
new NeoTodoSessionRepository(db).bind('todo', { adapter: 'hyperneo', id: 'worker-a' }, 1);

const registry = createOperationRegistry([
  createDesktopCallOperation(db, { dataDir, getSession: () => ({ workspacePath: workDir, status: 'active' }) }),
]);
const caller = { source: 'mcp', sessionId: 'worker-a', role: 'universal_read' } as const;
const server = createOperationMcpServer(registry, () => caller, undefined, 'desktop');
const [near, far] = InMemoryTransport.createLinkedPair();
await server.instance.connect(near);
const worker = new Client({ name: 'worker', version: '1' });
await worker.connect(far);

let sent = 0;
let refused = 0;
async function click(
  label: string,
  effect: string | undefined,
  card?: string,
  role = 'AXButton'
) {
  show(label, role);
  const args = { pid: Number(pid), window_id: Number(windowId), element_token: 's00000001:1', effect };
  const reply = await worker.callTool({ name: 'click', arguments: args });
  const result = JSON.parse((reply.content as { text: string }[])[0].text);
  assert.equal(result.dispatched, !card, `${label} (${role}): ${JSON.stringify(result)}`);
  if (card) {
    assert.equal(result.reason, 'action_needs_card', label);
    assert.equal(result.commitment.card, card, label);
  }
  console.log(`${label} (${role}): ${card ? `needs ${card} approval` : 'sent'}`);
  if (!card) sent++;
  else refused++;
}
const read = (await worker.callTool({
  name: 'get_window_state',
  arguments: { pid: Number(pid), window_id: Number(windowId), effect: 'account' },
})) as { content: { text: string }[] };
assert.equal(JSON.parse(read.content[0].text).dispatched, true, read.content[0].text);

await click('Accept the terms of service', 'continue', undefined, 'AXCheckBox');
await click('I agree to the privacy agreement before I pay', 'continue', undefined, 'AXCheckBox');
await click('I consent to paperless delivery', 'continue', undefined, 'AXCheckBox');
await click('I agree to the terms and confirm that I am 18+', 'continue', undefined, 'AXCheckBox');
await click('I agree to the terms and confirm my details', 'continue', undefined, 'AXCheckBox');
await click('Submit feedback', 'continue', undefined, 'AXLink');
await click('Consent management', 'continue', undefined, 'AXLink');
await click('Agree and continue', 'continue', undefined, 'AXLink');
await click('Submit', 'continue', 'account');
await click('I agree', 'continue', 'account');
await click('Accept the terms of service', undefined, 'account', 'AXCheckBox');
await click('Accept the terms of service', 'account', 'account', 'AXCheckBox');
await click('Accept terms and confirm order', 'continue', 'payment', 'AXCheckBox');
await click('Accept terms and cancel order', 'continue', 'delete', 'AXCheckBox');
await click('I agree to pay $42.00', 'continue', 'payment', 'AXCheckBox');
await click('\u540c\u610f\u652f\u4ed8', 'continue', 'payment', 'AXCheckBox');
await click('I agree to the terms and will pay $42.00', 'continue', 'payment', 'AXCheckBox');
await click('I agree to the terms and to pay $42.00', 'continue', 'payment', 'AXCheckBox');
await click('Agree & pay $42.00', 'continue', 'payment', 'AXCheckBox');
await click('I agree to the terms & to pay $42.00', 'continue', 'payment', 'AXCheckBox');
await click('I agree to the terms and confirm my purchase', 'continue', 'payment', 'AXCheckBox');
await click('\u540c\u610f\u5e76\u652f\u4ed8', 'continue', 'payment', 'AXCheckBox');
await click('I agree to the terms and confirm how I will pay', 'continue', undefined, 'AXCheckBox');
await click('Pay', 'continue', 'payment');
await click('Send', 'continue', 'send');
await click('Delete', 'continue', 'delete');
await click('Cancel order', 'continue', 'delete');
await click('Continue', 'payment', 'payment');
await click('Continue', undefined);
console.log(`sent=${sent} refused=${refused}`);
await worker.close();
db.close();
