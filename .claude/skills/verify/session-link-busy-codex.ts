import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import type { OperationDefinition, OperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
for (const name of ['data', 'bin', 'evidence']) mkdirSync(join(run, name), { recursive: true });
copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin/gh'));
process.env.PATH = `${join(run, 'bin')}:${process.env.PATH}`;
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
const hub = new MessageHub({ defaultSessionId: 'global' });
let transport: WebSocketClientTransport | undefined;
const evidence: Record<string, unknown[]> = { codex: [], results: [] };
const busy = { ok: false, reason: 'busy', detail: 'The Codex thread still has a live turn.' };
const local = { adapter: 'codex-desktop', id: 'thread-beyond-listing' };
const paired = { adapter: 'codex-desktop', id: 'thread-on-paired', daemon: 'paired-daemon' };
const row = (ref: object, title: string) => ({ ref, title, place: { machine: 'synthetic', name: 'synthetic' }, status: 'running', lastActivityAt: 1, link: `codex://threads/${title}` });
const listing = { places: [{ place: { machine: 'synthetic', name: 'synthetic' }, lastActivityAt: 1, openCount: 4, archivedCount: 0, adapters: ['codex-desktop'], work: [row({ ...local, daemon: 'paired-daemon' }, 'wrong-daemon'), row({ adapter: 'claude-desktop', id: local.id }, 'wrong-adapter'), row(local, 'busy-local'), row({ adapter: paired.adapter, id: paired.id }, 'wrong-local'), row(paired, 'busy-paired')] }], unreachable: [] };
try {
  app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }), disableGoalProcessing: true, disableWorktrees: true }, verbose: false });
  assert.notEqual(app.server.port, 8399);
  const manager = app.sessionManager;
  const real = manager.getOperationRegistry.bind(manager);
  const codex = (definition: OperationDefinition | undefined, answer: () => unknown) =>
    definition && ({ ...definition, execute: async (input, caller) => {
      const typed = input as { ref?: { adapter?: string }; adapters?: string[] };
      if (typed.ref?.adapter !== 'codex-desktop' && !typed.adapters?.includes('codex-desktop')) return definition.execute(input, caller);
      const value = answer();
      evidence.codex.push({ name: definition.name, input });
      return value;
    } } satisfies OperationDefinition);
  manager.getOperationRegistry = (): OperationRegistry => {
    const registry = real();
    return { entries: registry.entries, get: (name) => name === 'work.status' ? codex(registry.get(name), () => busy) : name === 'work.find' ? codex(registry.get(name), () => listing) : registry.get(name) };
  };
  transport = new WebSocketClientTransport({ url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false, createSocket: url => createLocalSocket(url, join(run, 'data/local-rpc.credential')) });
  hub.registerTransport(transport); await transport.initialize();
  const call = async (name: string, session: object) => {
    const result = await hub.request<any>('operation.invoke', { name, input: { session } });
    evidence.results.push({ name, session, result });
    return result;
  };
  for (const name of ['neo.session.link', 'neo.session.follow']) {
    const near = await call(name, local);
    assert.equal(near.name, 'busy-local', JSON.stringify(near));
    assert.equal(near.link, 'codex://threads/busy-local');
    const far = await call(name, paired);
    assert.equal(far.name, 'busy-paired', JSON.stringify(far));
    assert.equal(far.daemon, 'paired-daemon');
  }
  const finds = evidence.codex.filter((entry) => (entry as { name: string }).name === 'work.find').map((entry) => (entry as { input: { localOnly: boolean } }).input.localOnly);
  assert.deepEqual(finds, [true, false, true, false]);
  console.log(`PASS link and follow named busy Codex threads on this and a paired daemon. ${run}/evidence/session-link-busy-codex.json`);
} finally {
  writeFileSync(join(run, 'evidence/session-link-busy-codex.json'), JSON.stringify(evidence, null, 2));
  await transport?.close(); await app?.cleanup();
}
