import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { neoOverdueCard } from '../../../packages/daemon/src/lib/neo/attention/overdue-card.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoPublicationRepository } from '../../../packages/daemon/src/storage/repositories/neo-publication-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { verifyAnsweredCardsWeb } from './answered-card-records-web.ts';

const run = resolve(process.argv.at(-1)!);
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
assert(!existsSync(data));
mkdirSync(join(run, 'evidence'));
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });

const app = await createDaemonApp({
  config: getConfig({ host: '127.0.0.1', port: 0, dbPath: join(data, 'daemon.db') }),
  verbose: false,
});
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const conversationId = crypto.randomUUID();
  const sessionId = `neo:${conversationId}`;
  const now = new Date().toISOString();
  await app.db.createSession({
    id: sessionId,
    title: 'Synthetic card replies',
    workspacePath: run,
    createdAt: now,
    lastActiveAt: now,
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: {
      messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0,
    },
  });
  const db = app.db.getDatabase();
  new NeoRepository(db).reserveBinding({ sessionId, kind: 'neo', projectId: null });
  app.db.updateGlobalSettings({ language: 'en' });
  const store = new NeoAskTodoRepository(db);
  const owner = { sessionId };
  const context = () => ({ conversationId, language: 'en' as const, sourceMessageIds: [crypto.randomUUID()] });
  const yesno = {
    kind: 'yesno' as const,
    options: null,
    multiple: false,
    yesLabel: 'Run the check',
    noLabel: 'Skip the check',
  };
  const first = store.writeCardReply(context(), crypto.randomUUID(), () =>
    store.askQuestion('original', owner, { ...yesno, text: 'Check the draft?' }, Date.now())
  );
  assert(first);
  const replacement = store.askQuestion('replacement', owner, {
    ...yesno, text: 'Check the revised draft?',
  }, Date.now());
  assert(store.retireQuestion(first, 'Replaced', replacement.id, Date.now()));
  const choice = store.writeCardReply(context(), crypto.randomUUID(), () =>
    store.askQuestion('choice', owner, {
      ...yesno, kind: 'choice', text: 'Which check?', options: ['Smoke test', 'Full suite'],
    }, Date.now())
  );
  assert(choice);
  const overdue = store.writeCardReply(context(), crypto.randomUUID(), () =>
    store.askQuestion('overdue', owner, neoOverdueCard('neo_message_turn_overdue', 'message', {
      title: 'Is the cache ready?', reason: 'message_unanswered',
    }), Date.now())
  );
  assert(overdue);
  const publications = new NeoPublicationRepository(db).list(conversationId)!;
  assert.deepEqual(publications.map((row) => row.cardReply?.questionId), [first.id, choice.id, overdue.id]);
  assert(publications.every((row) => row.cardReply && !('askId' in row.cardReply)));

  const pair = await invokeOperation(
    app.sessionManager.getOperationRegistry(),
    'device.pair.create',
    { kind: 'human', name: 'Synthetic card browser' },
    { source: 'rpc', principal: 'local' }
  );
  assert.equal(pair.kind, 'completed');
  const { code } = (pair as { value: { code: string } }).value;
  await verifyAnsweredCardsWeb(app, run, 'en', 'standalone', code, 'standalone-card-replies-web.mjs');

  const answers = [replacement.id, choice.id, overdue.id].map((id) => store.getQuestion(id)?.answer);
  assert.deepEqual(answers, ['yes', ['Smoke test'], ['Let Neo handle it now']]);
  writeFileSync(join(run, 'evidence/card-replies.json'), JSON.stringify({ publications, answers }, null, 2));
  console.log('PASS: paired Neo chat followed the retired card, showed every button and displayed the selected labels after answering and after reload, with the one-day card in Chinese in chat and in the search pop-up on a Chinese screen.');
} finally {
  await app.cleanup();
}
