import assert from 'node:assert/strict';
import { mock } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Result, WorkArchived } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { observeSlowFile } from './slow-file.ts';

const run = resolve(process.argv.at(-1)!);
const mode = process.argv.at(-2);
assert(mode === 'open' || mode === 'archived');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
assert(!existsSync(join(run, 'data')));
process.chdir(run);

const records = join(run, 'home/Library/Application Support/Claude/claude-code-sessions/account/scope');
const cwd = join(run, 'workspace');
const evidence = join(run, 'evidence');
for (const dir of [records, cwd, evidence]) mkdirSync(dir, { recursive: true });
const id = 'local_archive-proof';
const file = join(records, id + '.json');
const record = { sessionId: id, cwd, title: 'Synthetic Claude Desktop archive', isArchived: mode === 'archived' };
writeFileSync(file, JSON.stringify(record));
writeFileSync(join(run, 'bin/claude'), '#!/bin/sh\ncase "$1" in agents) printf "[]\\n";; --version) printf "2.1.302\\n";; *) exit 19;; esac\n', { mode: 0o700 });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const readRecord = readFileSync;
const helperCalls: { sessionId: string; title: string }[] = [];
const helperPath = '../../../packages/daemon/src/lib/drivers/claude-remote-control.ts';
const helper = await import(helperPath);
mock.module(helperPath, () => ({
  ...helper,
  async runClaudeHelperArchive(target: { sessionId: string; title: string }) {
    helperCalls.push(target);
    assert.deepEqual(target, { sessionId: id, title: record.title });
    writeFileSync(file, JSON.stringify({ ...record, isArchived: true }));
    return { ok: true, value: {} };
  },
}));

const network = globalThis.fetch;
globalThis.fetch = (() => { throw new Error('External HTTP disabled'); }) as typeof fetch;
const { createDaemonApp } = await import('../../../packages/daemon/src/app.ts');
const { getConfig } = await import('../../../packages/daemon/src/config.ts');
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: (address) => createLocalSocket(address, join(run, 'data/local-rpc.credential')),
});
hub.registerTransport(transport);
try {
  assert(app.server.port > 0 && app.server.port !== 8399);
  await app.jobProcessor.stop();
  await transport.initialize();
  await observeSlowFile(run, file, 'readFile', async () => {
    const result = await hub.request<Result<WorkArchived>>('operation.invoke', {
      name: 'neo.session.archive',
      input: { ref: { adapter: 'claude-desktop', id } },
    });
    const saved = JSON.parse(readRecord(file, 'utf8'));
    writeFileSync(join(evidence, 'archive.json'), JSON.stringify({ mode, result, helperCalls, isArchived: saved.isArchived }));
    assert.deepEqual(result, { ok: true, value: { archived: mode === 'open' } });
    assert.equal(helperCalls.length, mode === 'open' ? 1 : 0);
    assert.deepEqual(saved, { ...record, isArchived: true });
  });
} finally {
  await transport.close();
  hub.cleanup();
  await app.cleanup();
  globalThis.fetch = network;
  mock.restore();
}
console.log('PASS: Claude Desktop archive result and helper calls matched the saved record.');
