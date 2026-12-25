import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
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
const workDir = join(dataDir, 'work');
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
const driverTools = (await readDesktopAppBuild(dataDir))?.driverTools;
const server = createOperationMcpServer(
  registry,
  () => caller,
  undefined,
  'desktop',
  undefined,
  undefined,
  driverTools
);
const [near, far] = InMemoryTransport.createLinkedPair();
await server.instance.connect(near);
const worker = new Client({ name: 'worker', version: '1' });
await worker.connect(far);
const offered = (await worker.listTools()).tools.map((tool) => tool.name);
assert.ok(offered.includes('listed_input'));

const field = (row: number) => ({ element_token: `s00000001:${row}`, value: 'a' });
async function send(name: string, rows: object[], reason: string | null) {
  const args = { pid: Number(pid), window_id: Number(windowId), rows };
  const reply = await worker.callTool({ name: 'listed_input', arguments: args });
  const result = JSON.parse((reply.content as { text: string }[])[0].text);
  assert.deepEqual([result.reason, result.dispatched], [reason, reason === null], name);
  console.log(`${name}: ${reason ?? 'sent'}`);
}
const windowReads = () =>
  readdirSync(workDir)
    .filter((name) => name.startsWith('log-'))
    .flatMap((name) => readFileSync(join(workDir, name), 'utf8').split('\n'))
    .filter((line) => line.startsWith('call get_window_state ')).length;
const form = (rows: object[]) =>
  writeFileSync(
    join(workDir, 'form.json'),
    JSON.stringify(
      Object.fromEntries(
        rows.map((row, at) => [
          `s00000001:${at + 1}`,
          { walk_order: at + 1, role: 'AXTextField', ...row },
        ])
      )
    )
  );
const read = { pid: Number(pid), window_id: Number(windowId), session: 'worker' };
async function readWindow() {
  await registry.get('desktop.call')!.execute({ tool: 'get_window_state', args: read }, caller);
}

form(Array.from({ length: 20 }, () => ({})));
await send('nothing read yet, one field', [field(1)], null);
await readWindow();
const before = windowReads();
await send(
  'twenty fields, read with a session and sent without one',
  Array.from({ length: 20 }, (_, at) => field(at + 1)),
  null
);
assert.equal(windowReads() - before, 1);
console.log('window reads for the twenty fields: 1');

form([{}, {}, { subrole: 'AXSecureTextField' }]);
await readWindow();
await send('two ordinary fields', [field(1), field(2)], null);
await send('one secure field', [field(1), field(3)], 'secure_field');
await send('one field no longer in the window', [field(1), field(9)], 'target_unverified');
const unlisted = { tool: 'unlisted_input', args: { pid: Number(pid), window_id: Number(windowId) } };
const other = await registry.get('desktop.call')!.execute(unlisted, caller);
assert.equal((other as { reason: string }).reason, 'tool_not_allowed');
console.log('a tool the driver does not list: tool_not_allowed');
await worker.close();
db.close();
