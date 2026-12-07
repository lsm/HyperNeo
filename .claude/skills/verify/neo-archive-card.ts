process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createOperationMcpServer } from '../../../packages/daemon/src/lib/operations/mcp-server.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
const app = await createDaemonApp({ config: { ...getConfig({ host: '127.0.0.1', port: 0,
  dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'home') }), disableWorktrees: true, disableGoalProcessing: true }, verbose: false });
await app.spaceRuntimeService.ready();
await app.jobProcessor.stop();
const root = `neo:${crypto.randomUUID()}`;
const sessions = { round: crypto.randomUUID(), chat: crypto.randomUUID(), busy: crypto.randomUUID() };
const titles = { round: 'Nightly goal round', chat: 'Old UI chat', busy: 'Loader fix in progress' };
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({ createSocket: createLocalSocket, url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false });
hub.registerTransport(transport);
const sdk = createOperationMcpServer(() => app.sessionManager.getOperationRegistry(), () => ({ role: 'neo', sessionId: root }));
const client = new Client({ name: 'archive-card-proof', version: '1' });
const [a, b] = InMemoryTransport.createLinkedPair();
const evidence: Record<string, unknown> = {};
const neo = async (name: string, input: unknown) => {
  const reply = await client.callTool({ name: 'invoke', arguments: { name, input } });
  assert(!reply.isError, JSON.stringify(reply));
  return JSON.parse((reply.content as { text: string }[])[0].text);
};
const human = (name: string, input: unknown) =>
  hub.request<{ value?: unknown }>('operation.invoke', { name, input });
const status = async (id: string) => (await app.db.getSession(id))?.status;
try {
  assert.notEqual(app.server.port, 8399);
  const now = new Date().toISOString();
  for (const [id, title] of [[root, 'Neo'], ...Object.entries(sessions).map(([key, id]) => [id, titles[key as keyof typeof titles]])])
    await app.db.createSession({ id, title, workspacePath: run, createdAt: now, lastActiveAt: now, status: 'active',
      config: { model: 'synthetic', maxTokens: 8192, temperature: 1 },
      metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  new NeoRepository(app.db.getDatabase()).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  await sdk.instance.connect(b); await client.connect(a); await transport.initialize();
  const refs = Object.values(sessions).map((id) => ({ adapter: 'hyperneo', id }));
  const store = new NeoAskTodoRepository(app.db.getDatabase());
  store.openMatter({ id: 'cleanup', sessionId: root, projectId: null, originMessageId: null, title: 'Clean up old sessions', request: 'Archive the old sessions', createdAt: Date.now() });
  const busy = store.openMatter({ id: 'busy', sessionId: root, projectId: null, originMessageId: null, title: 'Fix the loader', request: 'Fix the loader', createdAt: Date.now() });
  const todo = store.addTodo('busy-todo', busy.id, { title: 'Fix the loader', doneWhen: 'Merged', instruction: null, named: null, check: null }, Date.now());
  store.updateTodo(todo, { state: 'doing' }, Date.now());
  new NeoTodoSessionRepository(app.db.getDatabase()).bind(todo.id, refs[2], Date.now());

  evidence.before = await neo('neo.session.archive', { ref: refs[0] });
  assert.equal((evidence.before as { reason: string }).reason, 'not_started_by_us');
  const retireWhen = { pack: 'core', kind: 'evidence', params: { path: `${run}/card-no-longer-needed` } };
  const text = `Archive these finished sessions?\n- ${titles.round}\n- ${titles.chat}\n- ${titles.busy}`;
  evidence.hiddenTitle = await neo('neo.question.ask', { askId: 'cleanup', kind: 'choice', retireWhen,
    text: `Archive ${titles.round}?`, options: ['Archive them'], archive: { refs } });
  assert.match((evidence.hiddenTitle as { reason: string }).reason, /archive_body/);
  const asked = await neo('neo.question.ask', { askId: 'cleanup', kind: 'choice', retireWhen, text, options: ['Archive them'], archive: { refs } });
  evidence.asked = asked;
  assert.equal(asked.ok, true, JSON.stringify(asked));
  assert.deepEqual(asked.question.archive, { refs });
  evidence.openCard = await neo('neo.session.archive', { ref: refs[0], questionId: asked.question.id });
  assert.equal((evidence.openCard as { reason: string }).reason, 'not_started_by_us');

  evidence.answered = await human('neo.question.answer', { questionId: asked.question.id, answer: ['Archive them'] });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !store.getQuestion(asked.question.id)?.actionsAppliedAt) await Bun.sleep(100);
  evidence.statuses = { round: await status(sessions.round), chat: await status(sessions.chat), busy: await status(sessions.busy) };
  assert.deepEqual(evidence.statuses, { round: 'archived', chat: 'archived', busy: 'active' });
  const summaries = app.db.getJobQueueRepo().listActiveByPayload('mailbox', {
    'to.sessionId': root,
    messageUuid: `neo-archive-card:${asked.question.id}`,
  });
  evidence.summaryNotes = summaries.map((job) => job.payload);
  assert.equal(summaries.length, 1, 'Neo should get one summary');
  assert(JSON.stringify(summaries[0].payload).includes('live_todo'), 'the summary should name the refusal');
  console.log(`PASS: one human press archived ${titles.round} and ${titles.chat} (no start record); ${titles.busy} stayed active with live_todo; Neo got one summary naming it.`);
} finally {
  writeFileSync(join(run, 'evidence/archive-card.json'), JSON.stringify(evidence, null, 2));
  await client.close(); await sdk.instance.close();
  await transport.close(); hub.cleanup();
  await app.cleanup();
}
