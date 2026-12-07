import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { FIND_AGENT_RESULT_BUDGET_CHARS } from '../../../packages/daemon/src/lib/drivers/find-operation.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
for (const name of ['data', 'evidence', 'places']) mkdirSync(join(run, name), { recursive: true });
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
const hub = new MessageHub({ defaultSessionId: 'global' });
let transport: WebSocketClientTransport | undefined;
const PLACES = 40;
const PER_PLACE = 2;
try {
  app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }), disableGoalProcessing: true, disableWorktrees: true }, verbose: false });
  assert.notEqual(app.server.port, 8399);
  transport = new WebSocketClientTransport({ url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false, createSocket: (url) => createLocalSocket(url, join(run, 'data/local-rpc.credential')) });
  hub.registerTransport(transport);
  await transport.initialize();
  const neoSessionId = (await hub.request<{ sessionId: string }>('operation.invoke', { name: 'neo.open', input: {} })).sessionId;
  const created = new Set<string>();
  for (let p = 0; p < PLACES; p++) {
    const folder = join(run, 'places', `project-${p}`);
    mkdirSync(folder, { recursive: true });
    for (let s = 0; s < PER_PLACE; s++) {
      const { sessionId } = await hub.request<{ sessionId: string }>('session.create', { workspacePath: folder, title: `Paging fixture ${p}-${s}`, config: { provider: 'anthropic', model: 'haiku', thinkingLevel: 'off', queryMode: 'manual' } });
      created.add(sessionId);
    }
  }
  const registry = app.sessionManager.getOperationRegistry();
  const caller = { source: 'mcp' as const, role: 'neo', sessionId: neoSessionId };
  const seen: string[] = [];
  const pages: { cursor?: string; more?: boolean; chars: number; items: number }[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 40; page++) {
    const outcome = await invokeOperation(registry, 'work.find', { adapters: ['hyperneo'], limit: 50, ...(cursor ? { cursor } : {}) }, caller);
    assert.equal(outcome.kind, 'completed', JSON.stringify(outcome));
    const reply = outcome.value as { places: { work: { ref: { id: string } }[] }[]; more?: boolean; cursor?: string };
    const chars = JSON.stringify(reply.places).length;
    const ids = reply.places.flatMap((group) => group.work.map((work) => work.ref.id));
    pages.push({ cursor: reply.cursor, more: reply.more, chars, items: ids.length });
    assert(chars <= FIND_AGENT_RESULT_BUDGET_CHARS, `page ${page} is ${chars} chars`);
    seen.push(...ids);
    cursor = reply.cursor;
    if (!cursor) break;
  }
  const fixture = seen.filter((id) => created.has(id));
  writeFileSync(join(run, 'evidence/work-find-paging.json'), JSON.stringify({ created: created.size, seen: seen.length, fixtureSeen: fixture.length, distinct: new Set(seen).size, pages }, null, 2));
  assert(pages.length > 1, 'expected the fixture to need more than one page');
  assert.equal(new Set(seen).size, seen.length, 'an item was repeated across pages');
  assert.equal(new Set(fixture).size, created.size, 'a created session was never returned');
  console.log(`work.find paging: ${created.size} sessions over ${pages.length} pages, ${seen.length} items, none repeated or skipped`);
} finally {
  await transport?.close?.();
  await app?.cleanup?.();
}
