import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { NeoService } from '../../../packages/daemon/src/lib/neo/service.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { todoWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
import { verifyAnsweredCardsWeb } from './answered-card-records-web.ts';

const run = resolve(process.argv.at(-1)!);
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
assert(!existsSync(data));
mkdirSync(join(run, 'evidence'));
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });
let service: NeoService | undefined;
const recover = NeoService.prototype.recover;
NeoService.prototype.recover = async function () {
  service = this;
  return recover.call(this);
};
const app = await createDaemonApp({
  config: getConfig({ host: '127.0.0.1', port: 0, dbPath: join(data, 'daemon.db') }),
  verbose: false,
});
const evidence: Record<string, unknown> = {};
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  const conversationId = crypto.randomUUID();
  const sessionId = `neo:${conversationId}`;
  const now = new Date().toISOString();
  await app.db.createSession({
    id: sessionId,
    title: 'Synthetic question',
    workspacePath: run,
    createdAt: now,
    lastActiveAt: now,
    status: 'active',
    config: { queryMode: 'manual' },
    metadata: {
      messageCount: 0, totalTokens: 0, inputTokens: 0, totalCost: 0, toolCallCount: 0,
    },
  });
  const db = app.db.getDatabase();
  new NeoRepository(db).reserveBinding({ sessionId, kind: 'neo', projectId: null });
  app.db.updateGlobalSettings({ language: 'en' });
  const registry = () => app.sessionManager.getOperationRegistry();
  const neo = createOperationMcpHandler(registry, () => ({ sessionId, role: 'neo' }));
  const call = async (name: string, input: Record<string, unknown>) => {
    const result = await neo({ name, input });
    assert(!result.isError, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
  };
  const rpc = async (name: string, input: Record<string, unknown>) => {
    const result = await invokeOperation(registry(), name, input, { source: 'rpc', principal: 'local' });
    assert.equal(result.kind, 'completed');
    return (result as { value: Record<string, unknown> }).value;
  };
  const human = async (content: string, questionId?: string) => {
    const requestId = crypto.randomUUID();
    assert.equal((await rpc('neo.message.send', {
      sessionId, requestId, content,
      ...(questionId ? { replyTo: { kind: 'question', id: questionId } } : {}),
    })).ok, true);
    const messageId = app.db.getSDKMessageRepo().findMessageIdByUuid(sessionId, requestId);
    assert(messageId);
    await app.db.writeSDKMessage('updateMessageStatus', [messageId], 'consumed');
    return requestId;
  };
  const input = await human('Check the draft before sending it.');
  const check = { pack: 'core', kind: 'evidence', params: { path: join(run, 'finished.md') } };
  evidence.asked = await call('neo.question.ask', {
    kind: 'choice', input, text: 'Which draft should we check?', options: ['Short draft', 'Full draft'],
    retireWhen: check,
  });
  const asked = evidence.asked as { ok: boolean; question?: { id: string; sessionId?: string } };
  assert(asked.ok && asked.question, JSON.stringify(asked));
  assert.equal(asked.question.sessionId, sessionId);
  const store = new NeoAskTodoRepository(db);
  assert.equal(store.listOpenMatters().length, 0);
  const published = await rpc('neo.publication.read', { conversationId });
  evidence.publications = published;
  const [publication] = published.items as { cardReply: { sourceMessageIds: string[]; questionId: string; askId?: string } }[];
  assert.deepEqual(publication.cardReply.sourceMessageIds, [input]);
  assert.equal(publication.cardReply.questionId, asked.question.id);
  assert.equal(publication.cardReply.askId, undefined);

  const answer = await human('I prefer the short one.', asked.question.id);
  evidence.refusal = await call('neo.todo.add', {
    ...todoWork, input: answer, sourcePlan: null, title: 'Check the draft', instruction: 'Read it.',
    plan: false, after: [], check,
  });
  assert.deepEqual(evidence.refusal, {
    ok: false,
    reason: `card_reply: this message answered a card; it opens no work. Use the input this card served: ${input}.`,
  });
  assert.equal(store.listOpenMatters().length, 0);
  const retireInput = await human('Read the supporting notes.');
  const notes = join(run, 'notes.md');
  const retireCheck = { ...check, params: { path: join(run, 'notes-reviewed.md') } };
  writeFileSync(notes, '# Current notes\n');
  const drafts = join(data, 'handoffs', encodeURIComponent(sessionId), 'drafts');
  mkdirSync(drafts, { recursive: true });
  writeFileSync(join(drafts, 'handoff.md'), '# Saved handoff\n');
  const handoff = await call('handoff.publish', { name: 'handoff.md' });
  assert.equal(handoff.kind, 'published');
  const followUp = await call('neo.question.ask', {
    kind: 'reply', input: retireInput, text: 'Do the supporting notes cover it?',
    document: notes, artifacts: [handoff.publicReference], retireWhen: retireCheck,
  });
  assert(followUp.ok && followUp.question.sessionId === sessionId, JSON.stringify(followUp));
  const source = { kind: 'question', id: followUp.question.id };
  const live = await rpc('file.reference.read', { sourceMessageOrCard: source, reference: notes });
  const saved = await rpc('file.handoff.read', { source, reference: handoff.publicReference });
  evidence.attachments = { live, saved };
  evidence.forgedFile = await rpc('file.reference.read', {
    sourceMessageOrCard: source, reference: join(run, 'unmentioned.md'),
  });
  evidence.forgedHandoff = await rpc('file.handoff.read', {
    source, reference: { ...handoff.publicReference, name: 'other.md' },
  });
  assert(service);
  await service.sweepPacks();
  assert.equal(store.getQuestion(source.id)?.state, 'open');
  writeFileSync(retireCheck.params.path, 'The check passed.');
  await service.sweepPacks();
  evidence.retirement = await rpc('neo.question.get', { questionId: source.id });
  evidence.noticeCount = app.db.getJobQueueRepo().listActiveByPayload('neo_notes', {
    'to.sessionId': sessionId, messageUuid: `neo-question-retired:${source.id}`,
  }).length;
  assert.deepEqual({
    live: live.accepted,
    handoff: saved.accepted,
    state: (evidence.retirement as { question: { state: string } }).question.state,
    notices: evidence.noticeCount,
  }, { live: true, handoff: true, state: 'retired', notices: 1 });
  assert.match(Buffer.from(live.data as string, 'base64').toString(), /Current notes/);
  assert.match(Buffer.from(saved.data as string, 'base64').toString(), /Saved handoff/);
  assert.deepEqual(evidence.forgedFile, { accepted: false, reason: 'forbidden' });
  assert.deepEqual(evidence.forgedHandoff, { accepted: false, reason: 'forbidden' });
  console.log('PASS: the standalone question opened both files, refused forged references, and retired with one notice.');
  const pair = await rpc('device.pair.create', { kind: 'human', name: 'Synthetic question browser' });
  await verifyAnsweredCardsWeb(app, run, 'en', 'standalone', pair.code as string, 'neo-standalone-question-web.mjs');
  evidence.answer = store.getQuestion(asked.question.id)?.answer;
  assert.deepEqual(evidence.answer, ['Short draft']);
  console.log('PASS: the standalone card appeared in chat, its button answered it, and the chat reply could not open work.');
} finally {
  NeoService.prototype.recover = recover;
  writeFileSync(join(run, 'evidence/neo-standalone-question.json'), JSON.stringify(evidence, null, 2));
  await app.cleanup();
}
