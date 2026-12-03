import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { nextStepOwner } from '../../../packages/daemon/src/lib/neo/attention/owner.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'])
  assert.equal(process.env[key], undefined);
for (const dir of ['evidence', 'workspace']) mkdirSync(join(run, dir), { recursive: true });

const conversationId = '7c1d3c5e-2f7e-4a43-9d55-3f1f0c6a9b21';
const root = `neo:${conversationId}`;
const app = await createDaemonApp({
  config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
  verbose: false,
});
const evidence: Record<string, unknown> = {};

const invoke = async <T>(name: string, input: Record<string, unknown>) => {
  assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
  const ws = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`);
  await new Promise<void>((done, fail) => {
    ws.onopen = () => done();
    ws.onerror = () => fail(new Error('socket failed'));
  });
  try {
    return await new Promise<T>((done, fail) => {
      const id = crypto.randomUUID();
      const timeout = setTimeout(() => fail(new Error(`${name} timeout`)), 10000);
      ws.onmessage = (event) => {
        const reply = JSON.parse(String(event.data));
        if (reply.id !== id && reply.requestId !== id) return;
        clearTimeout(timeout);
        reply.error ? fail(new Error(JSON.stringify(reply.error))) : done(reply.data);
      };
      ws.send(
        JSON.stringify({
          id,
          type: 'REQ',
          method: 'operation.invoke',
          data: { name, input },
          sessionId: 'global',
          timestamp: new Date().toISOString(),
          version: '1.0.0',
        })
      );
    });
  } finally {
    ws.close();
  }
};
const replyTo = { kind: 'question', id: 'layout' };
const reply = (content: string) =>
  invoke<{ ok: boolean; requestId: string }>('neo.message.send', {
    sessionId: root,
    requestId: crypto.randomUUID(),
    content,
    replyTo,
  });
const notices = async () => {
  const page = await invoke<{ ok: boolean; items: { fullText: string }[] }>(
    'neo.publication.read',
    { conversationId }
  );
  assert.equal(page.ok, true);
  return page.items.map((item) => item.fullText);
};

try {
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const now = new Date().toISOString();
  await app.db.createSession({
    id: root,
    title: 'Synthetic choice card',
    workspacePath: join(run, 'workspace'),
    createdAt: now,
    lastActiveAt: now,
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  new NeoRepository(app.db.getDatabase()).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const store = new NeoAskTodoRepository(app.db.getDatabase());
  store.openAsk({ id: 'layout-ask', title: 'Layout', request: 'Pick a layout', sessionId: root, projectId: null, originMessageId: null, createdAt: 1 });
  store.addTodo('build', 'layout-ask', { title: 'Build the layout', doneWhen: 'Merged', check: null, instruction: 'Build it', named: null }, 1);
  app.db.getDatabase().prepare("UPDATE neo_todos SET state = 'doing', started_at = 2 WHERE id = 'build'").run();
  store.askQuestion('layout', 'layout-ask', { text: 'Which layout?', kind: 'choice', options: ['Rows', 'Cards'], multiple: false, noLabel: null, yesLabel: null, todos: ['build'] }, 3);
  const owner = () => {
    const row = new NeoTodoSessionRepository(app.db.getDatabase()).neoStepFacts().steps.find((step) => step.todo.id === 'build');
    assert(row, 'the running todo has step facts');
    return nextStepOwner({ ...row.facts, todo: row.todo, worker: { status: 'idle', since: 4 }, now: Date.now() });
  };

  const words = 'I need to look at both on my phone first';
  const remark = await reply(words);
  evidence.remark = remark;
  assert.equal(remark.ok, true);
  const history = await invoke<{
    ok: boolean;
    items: { role: string; ask?: { requestId: string; content: unknown; replyTo?: typeof replyTo } }[];
  }>('neo.conversation.read', { conversationId });
  assert.equal(history.ok, true);
  const saved = history.items.find(({ role, ask }) => role === 'human' && ask?.requestId === remark.requestId)?.ask;
  evidence.afterRemark = { card: store.getQuestion('layout'), owner: owner(), saved, notices: await notices() };
  assert.equal(store.getQuestion('layout')?.state, 'open', 'a remark leaves the card open');
  assert.deepEqual(owner(), { owner: 'human' }, 'the open card keeps the human as owner');
  assert.deepEqual(saved?.content, [{ type: 'text', text: words }], 'chat history contains the remark');
  assert.equal(saved?.replyTo?.kind, replyTo.kind);
  assert.equal(saved?.replyTo?.id, replyTo.id);
  assert.deepEqual(evidence.afterRemark.notices, [], 'the remark publishes no still-open notice');

  evidence.invalid = await reply('3');
  assert.equal(store.getQuestion('layout')?.state, 'open', 'an option number the card lacks leaves it open');
  assert.deepEqual(await notices(), [], 'the invalid number publishes no still-open notice');

  evidence.pick = await reply('2');
  evidence.afterPick = { card: store.getQuestion('layout'), notices: await notices() };
  assert.deepEqual(store.getQuestion('layout')?.answer, ['Cards'], 'a number picks the option');
  assert.deepEqual(evidence.afterPick.notices, [], 'a pick publishes no still-open notice');
  console.log(`PASS chat reply keeps choice open; ${run}/evidence/chat-reply-keeps-choice-open.json`);
} finally {
  await app.cleanup();
  writeFileSync(join(run, 'evidence/chat-reply-keeps-choice-open.json'), JSON.stringify(evidence, null, 2));
}
