import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { DevicePairingRepository } from '../../../packages/daemon/src/storage/repositories/device-pairing-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { verifyAnsweredCardsWeb } from './answered-card-records-web.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'));
copyFileSync(join(import.meta.dir, 'gh-stub.sh'), join(run, 'bin/gh'));
chmodSync(join(run, 'bin/gh'), 0o755);

const root = 'neo:10000000-0000-4000-8000-000000000002';
const workers = { prompt: 'needs_you', blocked: 'done', running: 'running' } as const;
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }),
    disableWorktrees: true,
    disableGoalProcessing: true,
  },
  verbose: false,
});
const raw = app.db.getDatabase();
try {
  assert.notEqual(app.server.port, 8399);
  await app.jobProcessor.stop();
  await app.db.updateGlobalSettings({ language: 'en' });
  const now = new Date().toISOString();
  for (const id of [root, ...Object.keys(workers)])
    await app.db.createSession({
      id,
      title: id === root ? 'Synthetic Neo' : `Worker ${id}`,
      workspacePath: run,
      createdAt: now,
      lastActiveAt: now,
      status: 'active',
      config: { queryMode: 'manual' },
      metadata: {
        messageCount: 0,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalCost: 0,
        toolCallCount: 0,
      },
    });
  new NeoRepository(raw).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const store = new NeoAskTodoRepository(raw);
  const sessions = new NeoTodoSessionRepository(raw);
  const handler = createOperationMcpHandler(
    () => app.sessionManager.getOperationRegistry(),
    () => ({ sessionId: root, role: 'neo' })
  );
  const cards: Record<string, { id: string; sourceSession?: { id: string; link: string | null } }> =
    {};
  for (const [id, live] of Object.entries(workers)) {
    store.openMatter({
      id: `ask-${id}`,
      sessionId: root,
      projectId: null,
      originMessageId: null,
      title: `Matter ${id}`,
      request: 'Synthetic waiting worker',
      createdAt: Date.now(),
    });
    const todo = store.addTodo(
      `todo-${id}`,
      `ask-${id}`,
      { title: `Step ${id}`, doneWhen: 'Done', check: null, instruction: 'Work', named: null },
      Date.now()
    );
    store.updateTodo(
      todo,
      {
        state: 'doing',
        ...(id === 'blocked' && {
          report: 'Blocked (needs_human): press Allow in the session',
        }),
      },
      Date.now()
    );
    sessions.bind(`todo-${id}`, { adapter: 'hyperneo', id }, Date.now());
    raw.prepare('UPDATE neo_todo_sessions SET live_status = ? WHERE todo_id = ?').run(live, `todo-${id}`);
    const result = await handler({
      name: 'neo.question.ask',
      input: {
        askId: `ask-${id}`,
        todoId: `todo-${id}`,
        kind: 'choice',
        text: `Press Allow for step ${id}`,
        options: ['Pressed, continue'],
        retireWhen: { pack: 'core', kind: 'evidence', params: { path: join(run, 'never') } },
      },
    });
    assert(!result.isError, JSON.stringify(result));
    const reply = JSON.parse(result.content[0].text);
    assert(reply.ok, JSON.stringify(reply));
    cards[id] = reply.question;
  }
  writeFileSync(join(run, 'evidence/cards.json'), JSON.stringify(cards, null, 2));
  writeFileSync(join(run, 'cards.json'), JSON.stringify(cards));
  assert.equal(cards.prompt.sourceSession?.link, '/session/prompt', 'card for a paused worker');
  assert.equal(cards.blocked.sourceSession?.link, '/session/blocked', 'card for needs_human');
  assert.equal(cards.running.sourceSession, undefined, 'card for a running worker');

  const repo = new DevicePairingRepository(raw);
  await verifyAnsweredCardsWeb(
    app,
    run,
    'en',
    'answers',
    repo.createCode('human', null, true, Date.now()).code,
    'waiting-card-open-session-web.mjs'
  );
  console.log('PASS: cards that send the human into a session carry Open session');
} finally {
  await app.cleanup();
  writeFileSync(join(run, 'evidence/cleanup.json'), JSON.stringify({ stopped: true }));
}
