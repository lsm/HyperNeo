import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { NeoQuestion } from '@hyperneo/shared/types/neo-ask';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { codexSetupQuestion } from '../../../packages/daemon/src/lib/drivers/codex-setup-question.ts';
import { neoDerivedId } from '../../../packages/daemon/src/lib/neo/derived-id.ts';
import { reportHomeConflict } from '../../../packages/daemon/src/lib/neo/home/conflicts.ts';
import { proposalQuestionId } from '../../../packages/daemon/src/lib/neo/proposal.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const run = resolve(process.argv.at(-1)!);
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
assert(!existsSync(data));
mkdirSync(join(run, 'evidence'), { recursive: true });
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
  matter?: { id: string; request: string };
  answeredByHuman?: boolean;
  reason?: string;
  questionId?: string;
  question?: NeoQuestion;
  entry?: { questions: NeoQuestion[] };
  answer?: string | string[];
  words?: string;
  todo?: { state: string };
  preference?: { value: unknown };
};
const human = async (name: string, input: unknown) => {
  const reply = await hub.request<Reply & { value?: Reply }>('operation.invoke', { name, input });
  return reply.value ?? reply;
};
const neo = async (name: string, input: unknown, callerId = sessionId): Promise<Reply> => {
  const mcp = createOperationMcpHandler(
    () => app.sessionManager.getOperationRegistry(),
    () => ({ role: 'neo', sessionId: callerId })
  );
  const reply = await mcp({ name, input });
  assert(!reply.isError, JSON.stringify(reply));
  return JSON.parse((reply.content[0] as { text: string }).text);
};

try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const now = new Date().toISOString();
  await app.db.createSession({
    id: sessionId,
    title: 'Synthetic button-only cards',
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
  const draft = {
    title: 'Synthetic budget proposal',
    request: 'Set the limit to 10?',
    sourcePlan: null,
    yesLabel: 'Set limit',
    noLabel: 'Keep limit',
  };
  const store = new NeoAskTodoRepository(db);
  const matter = store.openMatter({
    id: crypto.randomUUID(), sessionId, title: draft.title, projectId: null,
    request: draft.request, originMessageId: null, createdAt: Date.now(),
  });
  const proposalId = proposalQuestionId(matter.id);
  store.askQuestion(proposalId, matter.id, {
    text: draft.request, kind: 'yesno', options: null, multiple: false,
    yesLabel: draft.yesLabel, noLabel: draft.noLabel,
  }, Date.now());
  const revisionId = crypto.randomUUID();
  const revision = { replaces: proposalId, replyTo: revisionId, request: 'Set the limit to 20?' };
  const withoutReply = await neo('neo.matter.propose', revision);
  assert.match(withoutReply.reason ?? '', /^human_decision_required:/);
  const originalRefusal = await neo('neo.question.ask', {
    askId: matter.id, replaces: proposalId, kind: 'choice', text: revision.request,
    options: [draft.yesLabel, draft.noLabel],
    retireWhen: { pack: 'core', kind: 'evidence', params: { path: join(run, 'not-created') } },
  });
  assert.match(originalRefusal.reason ?? '', /^human_decision_required:/);
  const sentRevision = await human('neo.message.send', {
    sessionId, requestId: revisionId, content: 'Make it 20 instead.',
    replyTo: { kind: 'question', id: proposalId },
  });
  assert.equal(sentRevision.ok, true);
  const recordRevision = { questionId: proposalId, messageId: revisionId, answer: 'yes' };
  const chatRefusal = await neo('neo.question.recordReply', recordRevision);
  assert.match(chatRefusal.reason ?? '', /^button_required:/);
  evidence.push({ name: 'original proposal refusals', originalRefusal, chatRefusal });
  const revised = await neo('neo.matter.propose', revision);
  assert.equal(revised.ok, true, revised.reason);
  assert.equal(revised.matter?.id, matter.id);
  assert.equal(revised.matter?.request, revision.request);
  const readMatter = await human('neo.matter.read', { matterId: matter.id });
  const oldProposal = readMatter.entry?.questions.find((card) => card.id === proposalId);
  const revisedId = oldProposal?.replacedBy;
  assert(revisedId && revisedId !== proposalId);
  assert.equal(oldProposal.state, 'retired');
  const revisedProposal = readMatter.entry?.questions.find((card) => card.id === revisedId);
  assert.equal(revisedProposal?.state, 'open');
  assert.equal(revisedProposal?.kind, 'yesno');
  assert.equal(revisedProposal?.matterId, matter.id);
  assert.equal(revisedProposal?.text, 'Set the limit to 20?\n\nNo source plan.');
  assert.equal(revisedProposal?.yesLabel, draft.yesLabel);
  assert.equal(revisedProposal?.noLabel, draft.noLabel);
  const wrongReply = await neo('neo.matter.propose', { ...revision, replaces: revisedId });
  assert.match(wrongReply.reason ?? '', /^human_decision_required:/);
  const currentChat = await neo('neo.question.recordReply', { ...recordRevision, questionId: revisedId });
  assert.match(currentChat.reason ?? '', /^button_required:/);
  const stalePress = await human('neo.question.answer', { questionId: proposalId, answer: 'yes' });
  assert.match(stalePress.reason ?? '', /^question_closed:/);
  const todoDraft = {
    askId: matter.id, title: 'Record the limit', instruction: 'Record the limit.',
    plan: false, after: [], named: { workKind: 'general' }, estimate: { steps: 1, by: 'neo' },
    check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'not-created') } },
  };
  const pending = await neo('neo.todo.add', todoDraft);
  assert.match(pending.reason ?? '', /^ask_not_accepted:/);
  assert(pending.reason?.includes(revisedId));
  const approved = await human('neo.question.answer', { questionId: revisedId, answer: 'yes' });
  assert.equal(approved.question?.answeredBy, 'button');
  assert.equal((await neo('neo.todo.add', todoDraft)).ok, true);
  evidence.push({ name: 'revised proposal', withoutReply, oldProposal, revisedProposal, wrongReply, currentChat, stalePress, pending, approved });
  console.log('PASS: revised proposal kept its matter and labels; only the new button admitted work.');
  const standalone = 'synthetic-standalone';
  db.prepare(`INSERT INTO neo_questions (id, session_id, text, kind, created_at)
    VALUES (?, ?, 'Retire this question?', 'yesno', ?)`).run(standalone, sessionId, Date.now());
  const retirement = { questionId: standalone, reason: 'The question is obsolete.' };
  const stranger = await neo('neo.question.retire', retirement, `neo:${crypto.randomUUID()}`);
  assert.match(stranger.reason ?? '', /^other_session:/);
  const held = await human('neo.question.hold', { questionId: standalone, held: true, requestId: crypto.randomUUID() });
  assert.equal(held.question?.sessionId, sessionId);
  assert.equal('askId' in held.question, false);
  const refused = await neo('neo.question.retire', retirement);
  assert.match(refused.reason ?? '', /^question_held:/);
  const released = await human('neo.question.hold', { questionId: standalone, held: false, requestId: crypto.randomUUID() });
  assert.equal(released.ok, true);
  const retired = await neo('neo.question.retire', retirement);
  assert.equal(retired.question?.state, 'retired');
  assert.equal(retired.question?.sessionId, sessionId);
  assert.equal('askId' in retired.question, false);
  evidence.push({ name: 'standalone retirement', stranger, held, refused, released, retired });
  console.log('PASS: standalone hold and retire receipts carry the owner; strangers and retirement while held are refused.');
  const askId = 'synthetic-ask';
  store.openMatter({
    id: askId, sessionId, title: 'Synthetic choices', request: 'Review the choices',
    projectId: null, originMessageId: null, createdAt: Date.now(),
  });
  const choice = { kind: 'choice', text: 'Apply this synthetic choice?', options: ['Apply'] } as const;
  const input = {
    askId, ...choice,
    retireWhen: { pack: 'core', kind: 'evidence', params: { path: join(run, 'not-created') } },
  };
  const seed = (id: string, fields: Partial<Parameters<typeof store.askQuestion>[2]> = {}) =>
    store.askQuestion(
      id, askId,
      { ...choice, options: [...choice.options], multiple: false, noLabel: null, yesLabel: null, ...fields },
      Date.now()
    );
  const codexId = 'standalone-codex';
  const codex = codexSetupQuestion(store, async () => sessionId);
  await codex.open(codexId);
  const legacyCodex = 'legacy-codex';
  const legacyCodexAsk = neoDerivedId(`codex-setup:${legacyCodex}`);
  store.openMatter({
    id: legacyCodexAsk, sessionId, projectId: null, originMessageId: null,
    title: 'Legacy Codex setup', request: 'Approve setup.', createdAt: Date.now(),
  });
  store.askQuestion(legacyCodex, legacyCodexAsk, {
    ...choice, options: ['Set up Codex', 'Keep current setup'], multiple: false,
    noLabel: null, yesLabel: null, todos: [],
  }, Date.now());
  await codex.open(legacyCodex);
  const local = 'a'.repeat(40), remote = 'b'.repeat(40);
  const conflict = reportHomeConflict(
    {
      ok: false,
      conflict: {
        id: neoDerivedId(JSON.stringify([join(data, 'Neo'), local, remote])),
        text: 'Resolve the synthetic home conflict?',
        document: `File: "notes.md"\n\nLocal (${local})\nFirst version\n\nRemote (${remote})\nSecond version`,
      },
    },
    store,
    sessionId
  );
  const homeRepo = seed('legacy-home-repository');
  db.prepare("INSERT INTO neo_home_github (id, question_id, state) VALUES (1, ?, 'proposed')").run(homeRepo.id);
  const marked = await neo('neo.question.ask', { ...input, buttonOnly: true });
  assert.equal(marked.question?.cause, 'card-button-only');
  const rule = await neo('neo.rule.ask', { requestId: 'rule', add: ['Synthetic rule.'] });
  const setting = { pack: 'coding', scope: { kind: 'repo', key: 'synthetic/example' }, key: 'mergePolicy' };
  const proposal = {
    requestId: 'preference',
    values: [{ ...setting, value: 'ci_only' }],
  };
  const rejectedPreference = await neo('pack.preferences.ask', {
    ...proposal, values: [{ ...setting, value: 'invalid' }],
  });
  assert.equal(rejectedPreference.ok, false);
  const preference = await neo('pack.preferences.ask', proposal);
  assert.equal((await neo('pack.preferences.ask', proposal)).questionId, preference.questionId);
  evidence.push({ name: 'preference retry', rejectedPreference, preference });
  const cases = {
    marked: marked.question?.id,
    codex: codexId,
    legacyCodex,
    conflict: conflict.questionId,
    repository: homeRepo.id,
    rule: rule.questionId,
    preference: preference.questionId,
    proposal: seed(proposalQuestionId(askId)).id,
    relay: seed('relay', { cause: 'relay-session-proposal' }).id,
    archive: seed('archive', { archive: { refs: [{ adapter: 'hyperneo', id: 'synthetic-old-session' }] } }).id,
    goal: seed('goal-confirm', { cause: 'goal-confirm', kind: 'yesno', options: null }).id,
    homeSave: seed('home-save', { confirm: { path: 'direction.md', sha256: 'a'.repeat(64) } }).id,
  };
  const send = (questionId: string, requestId: string, content: string) =>
    human('neo.message.send', { sessionId, requestId, content, replyTo: { kind: 'question', id: questionId } });
  const standaloneCases = new Set(['codex', 'conflict', 'rule', 'preference']);
  for (const [name, questionId] of Object.entries(cases)) {
    assert(questionId, name);
    const card = store.getQuestion(questionId)!;
    const content = card.options?.[0] ?? 'yes';
    const requestId = crypto.randomUUID();
    const sent = await send(questionId, requestId, name === 'marked' ? '1' : content);
    if (standaloneCases.has(name)) {
      const stranger = await neo('neo.question.recordReply', { questionId, messageId: requestId, answer: content }, `neo:${crypto.randomUUID()}`);
      evidence.push({ name, stranger });
      assert.match(stranger.reason ?? '', /^other_session:/, name);
    }
    const recorded = await neo('neo.question.recordReply', { questionId, messageId: requestId, answer: content });
    const read = await human('neo.question.get', { questionId });
    const prompts = app.db.getSDKMessageRepo().getStoredPromptsByUuid(sessionId, requestId);
    const prompt = JSON.stringify(prompts[0]);
    const retired = await neo('neo.question.retire', { questionId, reason: 'Synthetic retirement' });
    const replaced = await neo('neo.question.ask', { ...input, askId: card.askId ?? askId, replaces: questionId });
    evidence.push({ name, sent, read, prompt, retired, replaced, recorded });
    assert.equal(sent.ok, true, name);
    assert.equal(read.question?.state, 'open', name);
    assert.match(recorded.reason ?? '', /^button_required:/, name);
    assert.equal(prompts.length, 1, name);
    assert(prompt.includes(questionId) && prompt.includes(card.text.split('\n')[0]), name);
    assert.match(retired.reason ?? '', /^human_decision_required:/, name);
    assert.match(replaced.reason ?? '', standaloneCases.has(name) ? /^other_ask:/ : /^human_decision_required:/, name);
    const answered = await human('neo.question.answer', { questionId, answer: content });
    evidence.push({ name, answered });
    assert.equal(answered.question?.answeredBy, 'button', name);
    if (standaloneCases.has(name)) {
      assert.equal(answered.question.sessionId, sessionId, name);
      assert.equal('askId' in answered.question, false, name);
    }
  }
  assert.equal(codex.answer(legacyCodex), true);
  codex.retire(legacyCodex, true);
  assert.equal(store.getMatter(legacyCodexAsk)?.status, 'done');
  const savedPreference = await human('pack.preferences.get', setting);
  evidence.push({ name: 'applied preference', savedPreference });
  assert.equal(savedPreference.preference?.value, 'ci_only');
  console.log('PASS: all four producers returned owner-only button receipts; the reused Codex card settled its legacy ask.');
  const ordinary = await neo('neo.question.ask', { ...input, text: 'Choose an ordinary option' });
  const questionId = ordinary.question!.id;
  for (const words of ['1', 'Apply', 'Which teams?']) {
    const messageId = crypto.randomUUID();
    assert.equal((await send(questionId, messageId, words)).ok, true);
    const read = await human('neo.question.get', { questionId });
    evidence.push({ name: 'intake', words, read });
    assert.equal(read.question?.state, 'open');
  }
  const words = '  Yes, apply it.  ';
  const messageId = crypto.randomUUID();
  assert.equal((await send(questionId, messageId, words)).ok, true);
  const invalid = await neo('neo.question.recordReply', { questionId, messageId, answer: 'Other' });
  assert.match(invalid.reason ?? '', /^invalid_answer:/);
  const recorded = await neo('neo.question.recordReply', { questionId, messageId, answer: 'Apply' });
  const read = await human('neo.question.get', { questionId });
  evidence.push({ name: 'recorded', invalid, recorded, read });
  assert.equal(recorded.ok, true);
  assert.deepEqual(recorded.answer, ['Apply']);
  assert.equal(recorded.words, words);
  assert.equal(read.answeredByHuman, true);
  const source = read.question?.answerProvenance;
  assert.equal(source?.words, words);
  assert.equal(source?.via, 'neo-chat');
  assert.equal(source?.viaName, 'Neo');
  assert.equal(source?.where, messageId);
  assert.equal(source?.at, Date.parse(source?.when ?? ''));

  const pendingRule = await neo('neo.rule.ask', {
    requestId: 'historical-rule',
    add: ['Historical chat cannot save this rule.'],
  });
  const pendingPreference = await neo('pack.preferences.ask', {
    requestId: 'historical-preference',
    values: [{ pack: 'coding', scope: { kind: 'repo', key: 'synthetic/legacy' }, key: 'mergePolicy', value: 'ci_only' }],
  });
  const seedHistoricalAnswer = (questionId: string, answer: string) =>
    db.prepare("UPDATE neo_questions SET state='answered', answer=?, answered_by='chat', answered_at=? WHERE id=?")
      .run(JSON.stringify([answer]), Date.now(), questionId);
  for (const [operation, questionId] of [
    ['neo.rule.applyAnswer', pendingRule.questionId],
    ['pack.preferences.applyAnswer', pendingPreference.questionId],
  ] as const) {
    assert(questionId);
    seedHistoricalAnswer(questionId, store.getQuestion(questionId)!.options![0]);
    const refused = await neo(operation, { questionId });
    evidence.push({ name: operation, refused });
    assert.deepEqual(refused, { ok: false, reason: 'human_apply_required' });
  }
  for (const [operation, questionId, table] of [
    ['neo.rule.applyAnswer', pendingRule.questionId, 'neo_rule_proposals'],
    ['pack.preferences.applyAnswer', pendingPreference.questionId, 'neo_pack_preference_proposals'],
  ] as const) {
    db.prepare(`UPDATE ${table} SET applied_at=? WHERE question_id=?`).run(Date.now(), questionId);
    const retried = await neo(operation, { questionId });
    evidence.push({ name: operation, retried });
    assert.deepEqual(retried, { ok: true }, 'A previously applied proposal must acknowledge a retry');
  }
  assert(!app.db.getGlobalSettings().neo?.standingRules?.includes('Historical chat cannot save this rule.'));
  assert(!db.prepare("SELECT 1 FROM neo_pack_preferences WHERE scope_key='synthetic/legacy'").get());

  console.log(`PASS: ${Object.keys(cases).length} cards kept their buttons; ordinary chat stayed open until Neo recorded its answer and exact words.`);
  console.log('PASS: historical chat applied neither a standing rule nor a pack setting, and acknowledged previously applied proposals without replay.');
} finally {
  try {
    await transport.close();
    hub.cleanup();
    await app.cleanup();
  } finally {
    writeFileSync(join(run, 'evidence/button-only-cards.json'), JSON.stringify(evidence, null, 2));
  }
}
