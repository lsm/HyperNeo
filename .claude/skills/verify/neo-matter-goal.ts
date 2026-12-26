import { todoWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { Client } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { createOperationMcpServer } from '../../../packages/daemon/src/lib/operations/mcp-server.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) assert.equal(process.env[key], undefined);
for (const dir of ['bin', 'evidence', 'workspace']) mkdirSync(join(run, dir), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });
const sourceFiles = (directory: string): string[] => readdirSync(directory, { withFileTypes: true })
  .flatMap(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : entry.isFile() ? [path] : [];
  });
const materialFiles = [
  ...['packages/daemon/src', 'packages/shared/src', 'packages/space/src',
    'packages/prompts/src', 'scripts', '.claude/skills/verify'].flatMap(sourceFiles),
  'package.json', 'bun.lock',
].sort();
const material = Object.fromEntries(materialFiles.map(path => [path,
  createHash('sha256').update(readFileSync(path)).digest('hex')]));
writeFileSync(join(run, 'evidence/source-material.json'), JSON.stringify({
  head: process.argv[3], headSource: process.argv[4],
  materialHash: createHash('sha256').update(JSON.stringify(material)).digest('hex'), files: material,
}, null, 2));
writeFileSync(join(run, 'evidence/head.txt'), `${process.argv[3]}\n`);

const root = `neo:${crypto.randomUUID()}`;
const app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true }, verbose: false });
const sdk = createOperationMcpServer(() => app.sessionManager.getOperationRegistry(), () => ({ sessionId: root, role: 'neo' }));
const client = new Client({ name: 'synthetic-matter-goal', version: '1.0' });
const [local, remote] = InMemoryTransport.createLinkedPair();
let ws: WebSocket | undefined;
const evidence: Record<string, unknown> = { port: app.server.port, transports: ['human WebSocket RPC', 'Neo MCP JSON-RPC over linked SDK transports'] };
const call = async (name: string, input: Record<string, unknown>) => {
  const result = await client.callTool({ name: 'invoke', arguments: { name, input } });
  assert(!result.isError, JSON.stringify(result));
  return JSON.parse((result.content as { text: string }[])[0].text);
};
const addTodo = (input: Record<string, unknown>) =>
  call('neo.todo.add', {
    ...todoWork, plan: false, after: [], instruction: input.title,
    check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'finished.md') } },
    ...input,
  });
try {
  await app.jobProcessor.stop();
  assert(![8399, 8499].includes(app.server.port));
  await sdk.instance.connect(remote);
  await client.connect(local);
  await app.db.createSession({ id: root, title: 'Synthetic matter goal', workspacePath: join(run, 'workspace'), createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  new NeoRepository(app.db.getDatabase()).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  ws = new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`, { headers: { authorization: `Bearer ${await readLocalCredential()}` } } as unknown as string[]);
  await new Promise((resolve, reject) => { ws!.onopen = resolve; ws!.onerror = reject; });
  const rpc = async (name: string, input: Record<string, unknown>) => {
    const id = crypto.randomUUID();
    const response = await new Promise<{ error?: unknown; data?: any }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${name} RPC timed out`)), 10000);
      ws!.onmessage = event => { const message = JSON.parse(String(event.data)); if (message.requestId === id) { clearTimeout(timer); resolve(message); } };
      ws!.send(JSON.stringify({ id, type: 'REQ', method: 'operation.invoke', data: { name, input }, sessionId: 'global', timestamp: new Date().toISOString(), version: '1.0.0' }));
    });
    assert(!response.error, JSON.stringify(response));
    return response.data;
  };
  const human = async (content: string) => {
    const id = crypto.randomUUID();
    const response = await new Promise<{ error?: unknown; data?: { ok: boolean } }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Human input RPC timed out')), 10000);
      ws!.onmessage = event => { const message = JSON.parse(String(event.data)); if (message.requestId === id) { clearTimeout(timer); resolve(message); } };
      ws!.send(JSON.stringify({ id, type: 'REQ', method: 'operation.invoke', data: { name: 'neo.message.send', input: { sessionId: root, requestId: id, content } }, sessionId: 'global', timestamp: new Date().toISOString(), version: '1.0.0' }));
    });
    assert(!response.error, JSON.stringify(response));
    const ids = app.db.getDatabase().prepare('SELECT id FROM sdk_messages WHERE session_id=? AND sdk_uuid=?').all(root, id) as { id: string }[];
    assert.equal(ids.length, 1);
    await app.db.writeSDKMessage('updateMessageStatus', ids.map(row => row.id), 'consumed');
    return id;
  };
  const goal = 'Ten people use it every week';
  const store = new NeoAskTodoRepository(app.db.getDatabase());
  const doneWhen = async (matterId: string) =>
    (await rpc("neo.matter.read", { matterId })).entry.matter.doneWhen ?? null;

  const input = await human('Find ten users');
  const omitted = await addTodo({ sourcePlan: null, input, title: 'List candidates' });
  assert.match(omitted.reason, /^goal_required:/);
  assert.equal(store.listOpenMatters().length, 0);
  const first = await addTodo({ sourcePlan: null, input, title: 'List candidates', goal });
  assert(first.ok, JSON.stringify(first));
  assert.equal(await doneWhen(first.todo.askId), goal);
  console.log('PASS omitted goal is refused; one call opens a goal the human read returns');

  const plain = await addTodo({ sourcePlan: null, input: await human('Fix the footer'), title: 'Fix the footer', goal: false });
  assert(plain.ok, JSON.stringify(plain));
  assert.equal(await doneWhen(plain.todo.askId), null);
  const joined = await addTodo({ input, title: 'Write to candidates' });
  assert(joined.ok && joined.todo.askId === first.todo.askId, JSON.stringify(joined));
  const second = await addTodo({ input, title: 'Follow up', goal: 'Another result' });
  assert.match(second.reason, /^goal_unused:/);
  console.log('PASS false opens an ordinary matter; joining needs no goal and refuses a new one');

  const proposal = { title: 'Cut the bill', request: 'Cut the hosting bill?', sourcePlan: null };
  const unstated = await call('neo.matter.propose', proposal);
  assert.match(unstated.reason, /^goal_required:/);
  const proposed = await call('neo.matter.propose', { ...proposal, goal: 'The bill is under fifty dollars' });
  assert(proposed.ok, JSON.stringify(proposed));
  const answered = await rpc('neo.question.answer', { questionId: proposed.proposal.questionId, answer: 'yes' });
  assert(answered.ok, JSON.stringify(answered));
  const opened = store.listOpenMatters().find(matter => matter.title === proposal.title)!;
  assert.equal(await doneWhen(opened.id), 'The bill is under fifty dollars');
  console.log('PASS an approved proposal opens with its goal');
  evidence.receipts = { omitted, first, plain, joined, second, unstated, proposed, answered };
} finally {
  ws?.close();
  await client.close();
  await sdk.instance.close();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/matter-goal.json'), JSON.stringify(evidence, null, 2));
}
