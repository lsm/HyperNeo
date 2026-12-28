import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { workerRoot } from '../../../packages/daemon/src/lib/data-dir.ts';
import { createHandoffOperations } from '../../../packages/daemon/src/lib/handoffs/operations.ts';
import { HandoffReference } from '../../../packages/daemon/src/lib/handoffs/outbox.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { observeSlowFile } from './slow-file.ts';

const [portText, mode, runText] = process.argv.slice(2);
assert(runText);
const run = resolve(runText);
const port = Number(portText);
const dataDir = join(run, 'data');
assert(Number.isInteger(port) && port > 0 && port < 65536 && port !== 8399);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, dataDir);
assert(!existsSync(dataDir));
assert(mode === 'publish' || mode === 'read');
const sessionId = 'synthetic-worker';
const name = 'report.md';
const text = 'Synthetic handoff report\n'.repeat(240);
const drafts = join(workerRoot(), 'handoffs', sessionId, 'drafts');
assert(drafts.startsWith(join(run, 'home') + '/'));
mkdirSync(drafts, { recursive: true, mode: 0o700 });
writeFileSync(join(drafts, name), text);
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

const registry = createOperationRegistry(createHandoffOperations((id) =>
  id === sessionId ? 'active' : null
));
const invoke = createOperationMcpHandler(registry, () => ({ sessionId }));
async function publish() {
  const reply = await invoke({ name: 'handoff.publish', input: { name } });
  assert(!reply.isError, reply.content[0].text);
  const result = JSON.parse(reply.content[0].text);
  assert.equal(result.kind, 'published', reply.content[0].text);
  const ref = HandoffReference.parse(result.reference);
  assert.equal(ref.byteLength, Buffer.byteLength(text));
  assert.equal(statSync(ref.path).mode & 0o777, 0o444);
  assert.equal(statSync(ref.path).nlink, 1);
  return ref;
}

const config = getConfig({ port, host: '127.0.0.1', dbPath: join(dataDir, 'daemon.db') });
const app = await createDaemonApp({ config, verbose: false });
const ws = createLocalSocket(`ws://127.0.0.1:${port}/ws`);
function read(reference: unknown): Promise<{ kind: string; data: string; complete: boolean }> {
  return new Promise((done, fail) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
      ws.removeEventListener('message', receive);
      fail(new Error('handoff.read timed out'));
    }, 15000);
    function receive(event: MessageEvent) {
      const reply = JSON.parse(String(event.data));
      if (reply.id !== id && reply.requestId !== id) return;
      clearTimeout(timer);
      ws.removeEventListener('message', receive);
      if (reply.error) fail(new Error(JSON.stringify(reply.error)));
      else done(reply.data);
    }
    ws.addEventListener('message', receive);
    ws.send(JSON.stringify({
      id, type: 'REQ', sessionId: 'global', method: 'operation.invoke',
      data: { name: 'handoff.read', input: { reference } },
      timestamp: new Date().toISOString(), version: '1.0.0',
    }));
  });
}

try {
  await new Promise<void>((done, fail) => {
    ws.onopen = () => done();
    ws.onerror = () => fail(new Error('Connection failed'));
  });
  const reference = mode === 'publish'
    ? await observeSlowFile(run, drafts, 'lstat', publish)
    : await publish();
  const result = mode === 'read'
    ? await observeSlowFile(run, reference.path, 'lstat', () => read(reference))
    : await read(reference);
  assert.equal(result.kind, 'read', JSON.stringify(result));
  assert.equal(Buffer.from(result.data, 'base64').toString(), text);
  assert.equal(result.complete, true);
  assert.deepEqual(await publish(), reference);
  writeFileSync(join(run, 'evidence', 'handoff.json'), JSON.stringify({
    mode, published: 1, retries: 1, completeReads: 1, bytes: reference.byteLength,
  }));
} finally {
  ws.close();
  await app.cleanup();
}
