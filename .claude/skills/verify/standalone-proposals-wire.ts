import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { NeoAnsweredCard } from '@hyperneo/shared/types/neo-answered-card';
import type { NeoAsk, NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { recordNeoRequestTodo } from '../../../packages/daemon/src/lib/neo/request-todo.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { verifyAnsweredCardsWeb } from './answered-card-records-web.ts';
import { approveStandaloneProposal } from './accepted-ask-fixtures.ts';

const run = resolve(process.argv.at(-1)!);
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
assert(!existsSync(data));
mkdirSync(join(run, 'evidence'));
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });

const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(data, 'daemon.db') }),
    disableWorktrees: true,
  },
  verbose: false,
});
const sessionId = `neo:${crypto.randomUUID()}`;
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  createSocket: createLocalSocket,
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
});
hub.registerTransport(transport);
const evidence: unknown[] = [];
type Reply = {
  ok: boolean;
  reason?: string;
  proposal?: { questionId: string };
  matter?: NeoAsk;
  question?: NeoQuestion;
  standaloneQuestions?: NeoQuestion[];
  answeredCards?: NeoAnsweredCard[];
  todoAsks?: { ask: NeoAsk }[];
};
const human = async (name: string, input: unknown) => {
  const reply = await hub.request<Reply & { value?: Reply }>('operation.invoke', { name, input });
  return reply.value ?? reply;
};
const mcp = createOperationMcpHandler(
  () => app.sessionManager.getOperationRegistry(),
  () => ({ role: 'neo', sessionId })
);
const neo = async (name: string, input: unknown): Promise<Reply> => {
  const reply = await mcp({ name, input });
  assert(!reply.isError, JSON.stringify(reply));
  return JSON.parse((reply.content[0] as { text: string }).text);
};

const propose = (title: string, request: string, replaces?: string, yesLabel = 'Start') =>
  neo('neo.matter.propose', { title, request, replaces, sourcePlan: null, yesLabel, noLabel: 'Skip' });
const answer = (questionId: string, choice: 'yes' | 'no') =>
  human('neo.question.answer', { questionId, answer: choice });
const snapshot = async () => {
  const result = await human('neo.snapshot', {});
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
};

const verifyBrowser = async () => {
  const pairing = await hub.request<{ ok: boolean; code: string }>('operation.invoke', {
    name: 'device.pair.create', input: { kind: 'human', name: 'Synthetic proposals browser' },
  });
  assert(pairing.ok);
  const declined = await propose('Organize drafts', 'Organize the draft files?');
  const approved = await propose('Review notes', 'Review the notes?', undefined, '去做');
  assert(declined.proposal && approved.proposal);
  const before = await snapshot();
  const browserTitles = ['Organize drafts', 'Review notes'];
  assert(!before.todoAsks?.some(({ ask }) => browserTitles.includes(ask.title)));
  writeFileSync(join(run, 'browser-cards.json'), JSON.stringify({ declined: declined.proposal.questionId, approved: approved.proposal.questionId }));
  await verifyAnsweredCardsWeb(app, run, 'en', 'standalone', pairing.code, 'standalone-proposals-wire-web.mjs');
  const after = await snapshot();
  assert.deepEqual(
    after.todoAsks?.filter(({ ask }) => browserTitles.includes(ask.title)).map(({ ask }) => ask.title),
    ['Review notes']
  );
  console.log('PASS: paired web UI displayed both standalone cards and their labels. Skip removed its card. Start created one matter.');
};

const verifyRecentRecords = async (yesId: string, noId: string, askId: string) => {
  const records = (await snapshot()).answeredCards ?? [];
  for (const [id, value, label] of [[yesId, 'yes', '去做'], [noId, 'no', 'Skip']]) {
    const record = records.find(({ questionId }) => questionId === id);
    assert(record, `The human snapshot must include the ${value} proposal answer`);
    assert(!Object.hasOwn(record, 'askId'));
    assert.equal(record.answeredBy, 'button');
    assert.deepEqual(record.picked, [{ value }]);
    assert.equal(value === 'yes' ? record.yesLabel : record.noLabel, label);
  }

  const db = app.db.getDatabase();
  const seed = db.prepare(`INSERT INTO neo_questions
    (id, matter_id, session_id, text, kind, state, answer, answered_at, answered_by, created_at)
    VALUES (?, ?, ?, 'Continue?', 'yesno', 'answered', '"yes"', ?, 'button', 1)`);
  const future = Date.now() + 60_000;
  db.transaction(() => {
    for (let i = 0; i < 30; i++)
      seed.run(`attached-${String(i).padStart(2, '0')}`, askId, null, future + Math.max(i, 1));
    seed.run('worker-answer', null, 'worker:synthetic', future + 30);
    seed.run('other-neo-answer', null, `neo:${crypto.randomUUID()}`, future + 31);
  })();
  const recent = (await snapshot()).answeredCards ?? [];
  assert.deepEqual(recent.map(({ questionId }) => questionId), [
    ...Array.from({ length: 29 }, (_, index) => `attached-${String(index + 1).padStart(2, '0')}`),
    'worker-answer',
  ]);
  assert(recent.slice(0, 29).every((record) => record.askId === askId));
  evidence.push({ proposals: records.filter(({ questionId }) => [yesId, noId].includes(questionId)), recent });
  console.log(`Observed both proposal answers and ${recent.length} newest records: 29 attached, one worker, zero from another Neo.`);
};

try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const now = new Date().toISOString();
  await app.db.createSession({
    id: sessionId,
    title: 'Synthetic proposals',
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
  await transport.initialize();
  const store = new NeoAskTodoRepository(db);
  const title = 'Review the fix';
  const request = 'Review https://github.com/synthetic/proof/pull/7';
  const first = await propose(title, request, undefined, '去做');
  const before = await snapshot();
  evidence.push({ first, before });
  assert.equal(first.ok, true);
  const id = first.proposal?.questionId;
  assert(id, 'The tool must return a proposal card before opening a matter');
  assert.equal(first.matter, undefined);
  assert.deepEqual(before.todoAsks ?? [], []);
  assert.equal(before.standaloneQuestions?.find((card) => card.id === id)?.yesLabel, '去做');
  const retry = await propose(title, request);
  assert.equal(retry.proposal?.questionId, id);
  const competitor = await propose('Deploy the fix', 'Deploy synthetic/proof#7');
  assert.match(competitor.reason ?? '', /^ask_open:/);
  assert(competitor.reason?.includes(id));

  const messageId = crypto.randomUUID();
  assert.equal((await human('neo.message.send', {
    sessionId, requestId: messageId, content: 'yes', replyTo: { kind: 'question', id },
  })).ok, true);
  const recorded = await neo('neo.question.recordReply', { questionId: id, messageId, answer: 'yes' });
  assert.match(recorded.reason ?? '', /^button_required:/);
  assert((await snapshot()).standaloneQuestions?.some((card) => card.id === id));

  const changed = await propose(title, `${request} after CI passes.`, id, '去做');
  const replacementId = changed.proposal?.questionId;
  assert(replacementId && replacementId !== id);
  const afterReplace = await snapshot();
  assert.deepEqual(afterReplace.standaloneQuestions?.map((card) => card.id), [replacementId]);
  assert.match((await answer(id, 'yes')).reason ?? '', /^question_closed:/);
  const yes = await answer(replacementId, 'yes');
  assert.equal(yes.question?.answer, 'yes');
  assert.equal(yes.question?.askId, undefined);
  const opened = await snapshot();
  assert.equal(opened.todoAsks?.length, 1);
  assert.equal(opened.todoAsks?.[0]?.ask.title, title);
  assert.equal((await answer(replacementId, 'yes')).ok, false);
  const accepted = await propose(title, request);
  assert.equal(accepted.matter?.id, opened.todoAsks?.[0]?.ask.id);
  assert.equal(accepted.matter?.request, `${request} after CI passes.`);

  const staleTitle = 'Check the report';
  const stale = await propose(staleTitle, 'Review the report.');
  const staleId = stale.proposal?.questionId;
  assert(staleId);
  store.openMatter({
    id: crypto.randomUUID(), sessionId, title: staleTitle, projectId: null,
    request: 'The human opened this work separately.', originMessageId: null, createdAt: Date.now(),
  });
  const beforeStale = await snapshot();
  await assert.rejects(() => approveStandaloneProposal(store, stale), /proposal_stale: ask_open:/);
  const staleYes = await answer(staleId, 'yes');
  assert.match(staleYes.reason ?? '', /^proposal_stale: ask_open:/);
  assert((await snapshot()).standaloneQuestions?.some((card) => card.id === staleId));
  const no = await answer(staleId, 'no');
  assert.equal(no.question?.answer, 'no');
  const final = await snapshot();
  assert.deepEqual(final.todoAsks?.map(({ ask }) => ask), beforeStale.todoAsks?.map(({ ask }) => ask));
  assert(!final.standaloneQuestions?.some((card) => card.id === staleId));

  const sessionTitle = 'Update the guide';
  const sessionMessage = crypto.randomUUID();
  recordNeoRequestTodo(store, {
    incident: sessionMessage, neoSession: sessionId, sender: 'synthetic-worker',
    text: sessionTitle, messageId: sessionMessage, now: Date.now(),
  });
  const separate = await propose(sessionTitle, 'Update the guide with the new examples?');
  const separateId = separate.proposal?.questionId;
  assert(separateId, 'A session request with the same title must still get a separate proposal');
  assert.equal((await answer(separateId, 'yes')).ok, true);
  const sameTitle = (await snapshot()).todoAsks?.filter(({ ask }) => ask.title === sessionTitle);
  assert.equal(sameTitle?.length, 2);
  assert(sameTitle?.some(({ ask }) => ask.originMessageId === sessionMessage));
  assert(sameTitle?.some(({ ask }) => ask.originMessageId === null));
  evidence.push({ separate, sameTitle });
  console.log('PASS: a same-title session request stayed open and the approved proposal opened separate work.');
  if (process.argv.includes('--desktop-app')) {
    const input = { title: 'Inspect the calculator', request: 'Check a calculation?', sourcePlan: null };
    const desktopApps = ['com.apple.calculator'];
    const original = await neo('neo.matter.propose', input);
    const originalId = original.proposal?.questionId;
    assert(originalId);
    const changedScope = await neo('neo.matter.propose', { ...input, desktopApps });
    assert.match(changedScope.reason ?? '', /^desktop_apps_need_new_card:/);
    const replacement = await neo('neo.matter.propose', { ...input, desktopApps, replaces: originalId });
    const replacementId = replacement.proposal?.questionId;
    assert(replacementId && replacementId !== originalId);
    const visible = (await snapshot()).standaloneQuestions?.find(({ id }) => id === replacementId);
    assert.match(visible?.text ?? '', /Calculator.*worker and its model will see everything/);
    const retry = await neo('neo.matter.propose', { ...input, desktopApps });
    assert.equal(retry.proposal?.questionId, replacementId);
    assert.equal((await answer(replacementId, 'yes')).ok, true);
    const approved = await neo('neo.matter.propose', input);
    assert.deepEqual(approved.matter?.desktopApps?.map(({ bundleId }) => bundleId), desktopApps);
    evidence.push({ changedScope, replacement, visible, retry, approved });
    console.log('PASS: changing apps requires a new card; the replacement discloses and retains the approved app.');
  }
  if (process.argv.includes('--web')) await verifyBrowser();
  const approvedMatter = opened.todoAsks?.[0]?.ask.id;
  assert(approvedMatter);
  await verifyRecentRecords(replacementId, staleId, approvedMatter);
  evidence.push({ retry, competitor, recorded, afterReplace, yes, opened, staleYes, no, final });
  console.log('PASS: zero matters before approval; retry reused the card; a competing key and chat approval were refused.');
  console.log('PASS: replacement retired the old card; yes created one matter; stale yes kept the card open; no changed no matter.');
} finally {
  try {
    await transport.close();
    hub.cleanup();
    await app.cleanup();
  } finally {
    writeFileSync(join(run, 'evidence/standalone-proposals-wire.json'), JSON.stringify(evidence, null, 2));
  }
}
