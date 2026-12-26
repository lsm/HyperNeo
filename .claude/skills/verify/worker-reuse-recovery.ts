import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { Result, WorkAdapter, WorkStarted, WorkSummary } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createWorkVerbOperations } from '../../../packages/daemon/src/lib/drivers/work-operations.ts';
import { createOperationMcpServer } from '../../../packages/daemon/src/lib/operations/mcp-server.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const evidence = join(run, 'evidence');
mkdirSync(evidence);
const place = { machine: 'fixture', name: 'Fixture', folder: join(run, 'project') };
mkdirSync(place.folder);
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: place.folder }),
  verbose: false,
});
const client = new Client({ name: 'worker-reuse-proof', version: '1' });
try {
  await app.jobProcessor.stop();
  const ref = { adapter: 'fixture', id: 'idle' };
  const identity = { provider: 'fixture', model: 'fixture-model', effort: 'medium' };
  const work: WorkSummary = { ref, place, title: 'Idle worker', status: 'done', lastActivityAt: 1 };
  const sent: string[] = [];
  let freshStarts = 0;
  let identityReads = 0;
  const adapter: WorkAdapter = {
    id: ref.adapter,
    identity: { configurable: false },
    capabilities: ['find', 'send', 'start'],
    find: () => [{ place, work: [work], lastActivityAt: 1, openCount: 1, archivedCount: 0, adapters: [ref.adapter] }],
    status: async () => ({ ok: true, value: { ...work, ...identity } }),
    send: async (worker) => {
      sent.push(worker.id);
      return { ok: true, value: { delivered: true } };
    },
    start: async () => {
      freshStarts++;
      return { ok: true, value: { ...work, ref: { ...ref, id: 'replacement' } } };
    },
  };
  const operations = createWorkVerbOperations({
    adapters: () => [adapter],
    remote: { list: () => [], invoke: async () => ({}) },
    daemonName: 'fixture',
    acceptedTodo: () => true,
    isOpenTodo: () => true,
    roleContext: async () => ({
      roles: [{ ...ref, role: 'do', model: identity.model, effort: identity.effort }],
      preparations: [{ id: ref.id, preparation: null }],
      shares: {},
      perRoundFields: [],
    }),
    startedIdentity: async () => {
      if (++identityReads === 1) throw new Error('synthetic identity lookup failure');
      return identity;
    },
  });
  const registry = createOperationRegistry(operations);
  const server = createOperationMcpServer(() => registry, () => ({ role: 'neo', sessionId: 'fixture-neo' }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(serverTransport);
  await client.connect(clientTransport);
  const start = async (message: string) => {
    const reply = await client.callTool({
      name: 'invoke',
      arguments: {
        name: 'work.start',
        input: { ...identity, adapter: ref.adapter, place, todoId: 'fixture-todo', title: work.title, message },
      },
    });
    const [content] = reply.content as { text: string }[];
    return { isError: reply.isError === true, result: JSON.parse(content.text) as Result<WorkStarted> };
  };
  const first = await start('Attempt with unavailable identity');
  assert(first.isError, JSON.stringify(first));
  assert.match(JSON.stringify(first.result), /synthetic identity lookup failure/);
  assert.deepEqual(sent, []);
  const retry = await start('Retry after identity recovery');
  const overlap = await start('Overlap the successful handoff');
  const observed = { first, retry, overlap, sent, freshStarts, identityReads };
  writeFileSync(join(evidence, 'worker-reuse-recovery.json'), JSON.stringify(observed, null, 2));
  assert(retry.result.ok, JSON.stringify(observed));
  assert.deepEqual(retry.result.value.ref, ref);
  assert.equal(retry.result.value.reused, true);
  assert(!overlap.result.ok && overlap.result.reason === 'worker_busy', JSON.stringify(overlap));
  assert.deepEqual(sent, [ref.id]);
  assert.equal(freshStarts, 0);
  assert.equal(identityReads, 2);
  process.stdout.write('3 MCP starts, 2 identity reads, 1 reused delivery, 0 fresh starts\n');
} finally {
  await client.close();
  await app.cleanup();
}
