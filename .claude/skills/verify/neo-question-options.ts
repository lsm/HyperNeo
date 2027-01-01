import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
mkdirSync(join(run, 'evidence'), { recursive: true });

const app = await createDaemonApp({
  config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true },
  verbose: false,
});
try {
  await app.jobProcessor.stop();
  await app.spaceRuntimeService.ready();
  const db = app.db.getDatabase();
  const sessionId = 'synthetic-neo';
  db.prepare(`INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata)
    VALUES (?,'Synthetic Neo',?,'2026-10-24T00:00:00Z','2026-10-24T00:00:00Z','active','{}','{}')`)
    .run(sessionId, run);
  new NeoRepository(db).reserveBinding({ sessionId, projectId: null, kind: 'neo' });
  const store = new NeoAskTodoRepository(db);
  const open = (id: string) => store.openMatter({
    id, sessionId, projectId: null, originMessageId: null, title: id, request: 'Verify question options', createdAt: 1,
  });
  open('new-question');
  open('stored-question');
  store.askQuestion('legacy', 'stored-question', {
    kind: 'reply', text: 'Where should the draft go?', options: null, multiple: false, noLabel: null, yesLabel: null,
  }, 2);

  const registry = app.sessionManager.getOperationRegistry();
  const neo = createOperationMcpHandler(registry, () => ({ sessionId, role: 'neo' }));
  const ask = {
    askId: 'new-question',
    text: 'Review the discussion now?',
    retireWhen: { pack: 'core', kind: 'evidence', params: { path: join(run, 'absent') } },
  };
  const rejected = await neo({ name: 'neo.question.ask', input: { ...ask, kind: 'reply' } });
  const count = store.listQuestions(ask.askId).length;
  writeFileSync(join(run, 'evidence/creation.json'), JSON.stringify({ rejected, count }, null, 2));
  assert.equal(rejected.isError, true, 'Neo can still create a question without buttons');
  assert.equal(count, 0);

  const options = ['Review now', 'Skip review'];
  const receipt = await neo({ name: 'neo.question.ask', input: { ...ask, kind: 'choice', options } });
  assert(!receipt.isError, JSON.stringify(receipt));
  const choice = JSON.parse(receipt.content[0].text);
  assert.equal(choice.ok, true);
  assert.deepEqual(choice.question.options, options);

  const human = (name: string, input: unknown) =>
    invokeOperation(registry, name, input, { source: 'rpc', principal: 'local' });
  const read = await human('neo.question.get', { questionId: 'legacy' });
  assert(read.kind === 'completed');
  assert.partialDeepStrictEqual(read.value, { ok: true, question: { kind: 'reply', options: null, state: 'open' } });
  const answered = await human('neo.question.answer', { questionId: 'legacy', answer: 'Put it in the review folder.' });
  assert(answered.kind === 'completed');
  assert.partialDeepStrictEqual(answered.value, { ok: true, question: { state: 'answered', answer: 'Put it in the review folder.' } });
  writeFileSync(join(run, 'evidence/answers.json'), JSON.stringify({ choice, read, answered }, null, 2));
  console.log('PASS: 0 reply-only cards created, 2 choice buttons returned, 1 legacy card read and answered');
} finally {
  await app.cleanup();
}
