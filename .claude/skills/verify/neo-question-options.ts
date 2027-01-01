import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NEO_FOCUSED_DISCUSSION } from '../../../packages/prompts/src/mod.ts';
import { verifyAnsweredCardsWeb } from './answered-card-records-web.ts';

const mode = process.argv[2];
assert(['probe', 'before', 'after'].includes(mode));
const run = resolve(process.argv[3]);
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
  const sessionId = 'neo:10000000-0000-4000-8000-000000000001';
  const sourceId = 'synthetic-discussion';
  db.prepare(`INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata)
    VALUES (?,'Synthetic Neo',?,'2026-10-24T00:00:00Z','2026-10-24T00:00:00Z','active','{}','{}'),
           (?,'Discussion draft',?,'2026-10-24T00:00:00Z','2026-10-24T00:00:00Z','active','{}','{}')`)
    .run(sessionId, run, sourceId, run);
  new NeoRepository(db).reserveBinding({ sessionId, projectId: null, kind: 'neo' });
  app.db.updateGlobalSettings({ language: 'en' });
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
  if (mode === 'before') {
    assert.equal(rejected.isError ?? false, false);
    assert.equal(count, 1);
    store.retireQuestions(ask.askId, Date.now());
  } else {
    assert.equal(rejected.isError, true, 'Neo can still create a question without buttons');
    const empty = await neo({
      name: 'neo.question.ask', input: { ...ask, kind: 'choice', options: [] },
    });
    assert.equal(empty.isError, true);
    const described = await neo({ name: 'operations.describe', input: { name: 'neo.question.ask' } });
    assert(!described.isError, JSON.stringify(described));
    const description = JSON.parse(described.content[0].text);
    assert.match(description.description, /use neo\.publication\.publish to send a plain message/);
    assert.equal(count, 0);
  }
  const options = ['Keep the session', 'Continue here'];
  if (mode !== 'before') {
    assert(NEO_FOCUSED_DISCUSSION.includes("options:['Keep the session','Continue here']"));
    assert(NEO_FOCUSED_DISCUSSION.includes('separate Open session control'));
  }
  const receipt = await neo({
    name: 'neo.question.ask',
    input: {
      ...ask,
      ...(mode === 'before' ? { kind: 'reply' } : { kind: 'choice', options }),
      sourceSession: { adapter: 'hyperneo', id: sourceId },
      focused: true,
    },
  });
  assert(!receipt.isError, JSON.stringify(receipt));
  const choice = JSON.parse(receipt.content[0].text);
  assert.equal(choice.ok, true, JSON.stringify(choice));
  assert.deepEqual(choice.question.options, mode === 'before' ? null : options);
  assert.equal(choice.question.sourceSession.id, sourceId);

  const human = (name: string, input: unknown) =>
    invokeOperation(registry, name, input, { source: 'rpc', principal: 'local' });
  if (mode !== 'probe') {
    const pair = await human('device.pair.create', { kind: 'human', name: 'Question proof browser' });
    assert(pair.kind === 'completed');
    const { code } = pair.value as { code: string };
    assert(code);
    writeFileSync(join(run, 'evidence/browser-input.json'), JSON.stringify({
      id: choice.question.id, before: mode === 'before',
    }));
    await verifyAnsweredCardsWeb(app, run, 'en', 'answers', code, 'neo-question-options-web.mjs');
    if (mode === 'after') assert.deepEqual(store.getQuestion(choice.question.id)?.answer, ['Continue here']);
  }
  if (mode !== 'before') {
    open('open-ended-question');
    store.addTodo('blocked-todo', 'open-ended-question', {
      title: 'Send the draft', doneWhen: 'Draft sent', check: ask.retireWhen,
      instruction: 'Send once the human gives a destination.', named: null,
    }, 1);
    const publication = await neo({
      name: 'neo.publication.publish', input: {
        requestId: 'open-ended', text: 'Where should I send the draft?',
      },
    });
    assert(!publication.isError, JSON.stringify(publication));
    assert.partialDeepStrictEqual(JSON.parse(publication.content[0].text), {
      accepted: true, publication: { fullText: 'Where should I send the draft?' },
    });
    assert.equal(store.listQuestions('open-ended-question').length, 0);
    const help = await neo({
      name: 'neo.question.ask', input: {
        askId: 'open-ended-question', todoId: 'blocked-todo', kind: 'choice',
        text: 'Would you like help choosing a destination?', options: ['Help me decide'],
      },
    });
    assert(!help.isError, JSON.stringify(help));
    const linked = JSON.parse(help.content[0].text);
    assert.equal(linked.ok, true, JSON.stringify(linked));
    assert.deepEqual(linked.question.todos, ['blocked-todo']);
    const blocked = await neo({ name: 'neo.todo.done', input: { todoId: 'blocked-todo' } });
    assert.match(blocked.content[0].text, /card_unanswered/);
    console.log('PASS: plain question published and linked choice blocks todo completion');
  }
  const read = await human('neo.question.get', { questionId: 'legacy' });
  assert(read.kind === 'completed');
  assert.partialDeepStrictEqual(read.value, { ok: true, question: { kind: 'reply', options: null, state: 'open' } });
  const answered = await human('neo.question.answer', { questionId: 'legacy', answer: 'Put it in the review folder.' });
  assert(answered.kind === 'completed');
  assert.partialDeepStrictEqual(answered.value, { ok: true, question: { state: 'answered', answer: 'Put it in the review folder.' } });
  writeFileSync(join(run, 'evidence/answers.json'), JSON.stringify({ choice, read, answered }, null, 2));
  console.log(`PASS: ${count} reply-only cards created by the attempted legacy request, ${choice.question.options?.length ?? 0} focused choice options, 1 legacy card read and answered`);
} finally {
  await app.cleanup();
}
