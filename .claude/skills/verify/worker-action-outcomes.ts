import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';

const run = resolve(process.argv.at(-1)!);
const dbPath = join(run, 'data/daemon.db');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(dbPath));
mkdirSync(join(run, 'evidence'));
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const askId = 'fixture-approval-outcomes';
const action = {
  kind: 'send' as const,
  app: 'com.example.fixture',
  summary: 'Send the prepared message',
  call: { tool: 'press_key', args: { key: 'Return', element_token: 'fixture-target' } },
};
const config = getConfig({ port: 0, host: '127.0.0.1', dbPath });
const boot = async () => {
  const daemon = await createDaemonApp({ config, verbose: false });
  await daemon.spaceRuntimeService.ready();
  await daemon.jobProcessor.stop();
  return daemon;
};
let app = await boot();
async function rpc(name: string, input: unknown) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'rpc.ts'), name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: String(app.server.port) },
    stdout: 'pipe',
    stderr: 'inherit',
  });
  const { reply } = JSON.parse(await new Response(child.stdout).text());
  assert.equal(await child.exited, 0);
  assert(reply.ok, JSON.stringify(reply));
  return reply;
}

try {
  const db = app.db.getDatabase();
  const store = new NeoAskTodoRepository(db);
  const sessionId = 'fixture-neo';
  await app.db.createSession({
    id: sessionId, title: sessionId, workspacePath: run,
    createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(),
    status: 'active', config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  store.openAsk({ id: askId, sessionId, projectId: null, originMessageId: null, title: 'Fixture', request: 'Review an action', createdAt: 1 });
  const questions = [
    ['interrupted', 'pending'],
    ['recorded', { done: 'Confirmed' }],
    ['legacy', undefined],
  ] as const;
  for (const [id, outcome] of questions) {
    store.askQuestion(id, askId, {
      action, kind: 'choice', text: action.summary, options: ['Approve', "Don't approve"],
      multiple: false, noLabel: null, yesLabel: null,
    }, 2);
    db.prepare(`UPDATE neo_questions SET state = 'answered', answered_by = 'button',
      answer = '["Approve"]', answered_at = 3, actions_applied_at = 4, action_json = ? WHERE id = ?`)
      .run(JSON.stringify({ ...action, outcome }), id);
  }
  await app.cleanup();
  app = await boot();
  const read = await rpc('neo.ask.read', { askId });
  const observed = Object.fromEntries(read.entry.questions.map(({ id, action }: {
    id: string; action?: { outcome?: unknown };
  }) => [id, action]));
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(observed, null, 2));
  assert.deepEqual(observed.interrupted, { ...action, outcome: { unknown: 'Daemon restarted before recording the outcome.' } });
  assert.deepEqual(observed.recorded, { ...action, outcome: { done: 'Confirmed' } });
  assert.deepEqual(observed.legacy, action);
  console.log('PASS: restart recovered one interrupted approval, retained the recorded result and left the legacy card spent');
} finally {
  await app.cleanup();
  writeFileSync(join(run, 'evidence/cleanup.json'), JSON.stringify({ stopped: true }));
}
