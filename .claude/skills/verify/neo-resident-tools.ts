process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { Client } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import { createOperationRpcHandler } from '../../../packages/daemon/src/lib/operations/rpc-adapter.ts';
import { createOperationMcpServer } from '../../../packages/daemon/src/lib/operations/mcp-server.ts';
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { NEO_RESIDENT_FAMILIES, residentOperation } from '../../../packages/daemon/src/lib/operations/resident-tools.ts';
import { operationsCapabilityContribution } from '../../../packages/daemon/src/lib/operations/door-briefing.ts';
import { createOperationRegistry, defineOperation } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { z } from '../../../packages/daemon/node_modules/zod/index.js';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { approveStandaloneProposal } from './accepted-ask-fixtures.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o700);
const app = await createDaemonApp({
  config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true },
  verbose: false,
});
const evidence: unknown[] = [];
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const registry = app.sessionManager.getOperationRegistry();
  const rpc = createOperationRpcHandler(registry, () => ({}));
  const rpcContext = { messageId: 'proof', sessionId: 'global', method: 'operation.invoke', timestamp: 'proof' };
  const root = await rpc({ name: 'neo.open', input: {} }, rpcContext);
  assert(root.sessionId);
  const server = createOperationMcpServer(registry, () => ({ role: 'neo', sessionId: root.sessionId }), undefined, 'neo');
  const client = new Client({ name: 'resident-proof', version: '1' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(right);
  await client.connect(left);
  try {
    const tools = (await client.listTools()).tools;
    assert(tools.find(tool => tool.name === 'invoke')!.description!.includes('message.send acceptance means durable mailbox persistence, not an agent reply'));
    const names = tools.map(({ name }) => name).sort();
    assert.deepEqual(names, ['invoke', ...NEO_RESIDENT_FAMILIES.map(({ name }) => name)].sort());
    const call = async (name: string, args: Record<string, unknown>) => {
      const reply = await client.callTool({ name, arguments: args });
      assert(Array.isArray(reply.content));
      const text = reply.content[0] as { text: string };
      let value: unknown;
      try { value = JSON.parse(text.text); } catch { assert.equal(reply.isError, true); value = text.text; }
      return { value: value as Record<string, unknown>, isError: reply.isError === true };
    };
    const invoke = (name: string, input: Record<string, unknown>) => call('invoke', { name, input });
    let routes = 0;
    for (const family of NEO_RESIDENT_FAMILIES) {
      for (const action of family.actions) {
        const name = residentOperation(family, action);
        assert(registry.get(name), name);
        const described = await invoke('operations.describe', { name });
        assert.equal(described.value.found, true);
        const input = { proof: true };
        const wrapped = await call(family.name, { ...(family.actions.length > 1 ? { action } : {}), input });
        const canonical = await invoke(name, input);
        assert.deepEqual(wrapped, canonical, name);
        routes++;
      }
    }
    assert.equal(routes, NEO_RESIDENT_FAMILIES.flatMap(({ actions }) => actions).length);
    assert.equal((await call('neo_todo', { action: 'start', input: {} })).isError, true);
    const opened = await call('neo_matter', {
      action: 'propose',
      input: { title: 'Resident proof', request: 'Check resident routing', sourcePlan: null, goal: false },
    });
    assert.equal(opened.isError, false, JSON.stringify(opened.value));
    const { ok, proposal } = opened.value as { ok: boolean; proposal: { questionId: string } };
    assert.equal(ok, true);
    assert(!('matter' in opened.value));
    assert(!('ask' in opened.value));
    const matter = await approveStandaloneProposal(
      new NeoAskTodoRepository(app.db.getDatabase()),
      { ok, proposal },
      (questionId) => rpc({ name: 'neo.question.answer', input: { questionId, answer: 'yes' } }, rpcContext)
    );
    const read = await invoke('neo.matter.read', { matterId: matter.id });
    assert.equal(read.value.ok, true);
    assert.equal((read.value.entry as { matter: { title: string } }).matter.title, 'Resident proof');
    const verbs = ['read', 'history', 'doneTodos', 'propose', 'outcome', 'topic', 'settle', 'search'];
    for (const verb of verbs) {
      const legacy = `neo.ask.${verb}`;
      const refused = await invoke(legacy, {});
      assert.equal(refused.value.code, 'unknown_operation');
      assert.equal((await invoke('operations.describe', { name: legacy })).value.found, false);
      assert.equal((await invoke('operations.describe', { name: `neo.matter.${verb}` })).value.found, true);
    }
    const oldList = await invoke('operations.list', { prefix: 'neo.ask', all: true });
    assert.deepEqual(oldList.value, { total: 0, names: [], next: null });
    const matterList = await invoke('operations.list', { prefix: 'neo.matter' });
    assert.deepEqual(matterList.value, { total: 3, names: ['neo.matter.doneTodos', 'neo.matter.doneWhen', 'neo.matter.history'], next: null });
    evidence.push({ opened, read, oldList, matterList, refusedLegacyCalls: verbs.length });
    const index = await invoke('operations.list', {});
    assert.deepEqual(await invoke('operations.list', { all: true }), index);
    const door = operationsCapabilityContribution(server, { get: registry.get, get entries(): never { throw new Error('Neo briefing must not enumerate operations'); } }, { source: 'mcp', role: 'neo' }).briefing;
    const definitions = tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    const bytes = Buffer.byteLength(JSON.stringify({ tools: definitions, door }));
    const listBytes = Buffer.byteLength(JSON.stringify(index.value));
    let described = 0;
    for (const family of NEO_RESIDENT_FAMILIES) {
      const text = tools.find(tool => tool.name === family.name)!.description!;
      for (const action of family.actions) {
        assert(text.includes(registry.get(residentOperation(family, action))!.description), `${family.name} ${action}`);
        assert(text.includes(family.actions.length > 1 ? `### ${action} {` : 'input {'), `${family.name} ${action} heading`);
        described++;
      }
    }
    assert(tools.find(tool => tool.name === 'neo_publish')!.description!.includes('a short bold title line that states the conclusion'));
    assert(tools.find(tool => tool.name === 'neo_publish')!.description!.includes('the chat then shows a button that opens that session in Claude or Codex'));
    const computerUse = await invoke('neo.pack.read', { id: 'computer-use' });
    const instructions = String(computerUse.value.instructions);
    for (const operation of ['work.remoteControl', 'work.status', 'neo.session.follow', 'neo.session.archive'])
      assert(instructions.includes(operation), `computer-use describes ${operation}`);
    assert.doesNotMatch(instructions, /neo-helper|desktop-wake/);
    assert(instructions.includes('The daemon alone manages Remote Control, session archiving and session closing.'));
    console.log('PASS computer-use: 4 daemon operations, 0 helper names');
    evidence.push({ computerUse });
    evidence.push({ tools: definitions, door, bytes, listBytes, routes, described });
    const prefixes = (index.value as { prefixes: { prefix: string; count: number }[] }).prefixes;
    assert.deepEqual(Object.keys(index.value), ['prefixes']);
    assert(Array.isArray(prefixes), 'count-only namespace listing');
    assert(prefixes.some(({ prefix, count }) => prefix === 'voice' && count >= 1), 'voice namespace');
    for (const row of prefixes) assert.deepEqual(Object.keys(row).sort(), ['count', 'prefix']);
    console.log(`PASS tools=${tools.length} routes=${routes} described=${described} bytes=${bytes} listBytes=${listBytes}`);

  } finally {
    await client.close();
    await server.instance.close();
  }

  let guardedExecutions = 0;
  const guardRegistry = createOperationRegistry(['neo.publication.publish', 'neo.session.archive', 'neo.speech.say'].map(name => defineOperation({
    name, description: name, inputSchema: z.object({ text: z.string() }), resultSchema: z.unknown(),
    execute: async () => { guardedExecutions++; return {}; },
  })));
  const guardServer = createOperationMcpServer(guardRegistry, () => ({ role: 'neo' }), undefined, 'neo');
  const guardClient = new Client({ name: 'single-action-proof', version: '1' });
  const [guardLeft, guardRight] = InMemoryTransport.createLinkedPair();
  try {
    await guardServer.instance.connect(guardRight);
    await guardClient.connect(guardLeft);
    for (const name of ['neo_publish', 'neo_session', 'neo_speech']) {
      const reply = await guardClient.callTool({ name, arguments: { action: 'wrong', input: { text: 'valid' } } });
      assert.equal(reply.isError, true, name);
    }
    assert.equal(guardedExecutions, 0);
    evidence.push({ guardedExecutions, rejectedSingleActions: 3 });
  } finally {
    await guardClient.close();
    await guardServer.instance.close();
  }
  const other = createOperationMcpServer(registry, () => ({ role: 'workflow_worker' }));
  const otherClient = new Client({ name: 'non-neo-proof', version: '1' });
  const [otherLeft, otherRight] = InMemoryTransport.createLinkedPair();
  try {
    await other.instance.connect(otherRight);
    await otherClient.connect(otherLeft);
    assert.deepEqual((await otherClient.listTools()).tools.map(({ name }) => name), ['invoke']);
    const legacy = await otherClient.callTool({
      name: 'invoke', arguments: { name: 'neo.ask.propose', input: {} },
    });
    assert(Array.isArray(legacy.content));
    assert.equal(JSON.parse((legacy.content[0] as { text: string }).text).code, 'unknown_operation');
    evidence.push({ nonNeoTools: 1 });
  } finally {
    await otherClient.close();
    await other.instance.close();
  }

} finally {
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
  await app.cleanup();
}
