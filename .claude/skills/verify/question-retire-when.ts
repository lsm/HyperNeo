process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { NeoQuestion, NeoTodo } from '@hyperneo/shared/types/neo-ask';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { decideCodingDaemonMerge } from '../../../packages/daemon/src/lib/neo/packs/coding/daemon-merge-gates.ts';
import { CodingPrLedgerRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-ledger.ts';
import { CodingTodoPrRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/todo-prs.ts';
import { NEO_BUTTON_ONLY } from '../../../packages/daemon/src/lib/neo/button-only-card.ts';
import { renderAddress } from '../../../packages/daemon/src/lib/mailbox/address.ts';
import { enqueueMailboxEntry } from '../../../packages/daemon/src/lib/mailbox/enqueue.ts';
import { createMailboxEntry } from '../../../packages/daemon/src/lib/mailbox/entry.ts';
import { NeoService } from '../../../packages/daemon/src/lib/neo/service.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data/daemon.db')));
mkdirSync(join(run, 'evidence'), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const nativeFetch = globalThis.fetch;
globalThis.fetch = ((input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  assert(['127.0.0.1', 'localhost'].includes(url.hostname), `external HTTP refused: ${url.hostname}`);
  return nativeFetch(input, init);
}) as typeof fetch;
let service: NeoService | undefined;
const recover = NeoService.prototype.recover;
NeoService.prototype.recover = async function () {
  service = this;
  return recover.call(this);
};
const owner = 'neo:10000000-0000-4000-8000-000000009400';
const receipts: unknown[] = [];
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let ws: WebSocket | undefined;
type Receipt = { entry?: { state: string; todos: NeoTodo[]; questions: NeoQuestion[] }; ok?: boolean; reason?: string; records?: string[]; question?: NeoQuestion; todos?: NeoTodo[]; code?: string; answeredByHuman?: boolean; error?: unknown };
async function rpc<T = Receipt>(name: string, input: unknown, operation = true): Promise<T> {
  assert(ws);
  const id = crypto.randomUUID();
  const result = await new Promise<T>((done, fail) => {
    const timeout = setTimeout(() => fail(new Error(`${name} timed out`)), 15000);
    ws!.onmessage = (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id !== id && message.requestId !== id) return;
      clearTimeout(timeout);
      done(message.error ? { error: message.error } : message.data.value ?? message.data);
    };
    ws!.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method: operation ? 'operation.invoke' : name, data: operation ? { name, input } : input, timestamp: new Date().toISOString(), version: '1.0.0' }));
  });
  receipts.push({ name, input, result });
  return result;
}
try {
  app = await createDaemonApp({ config: getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), verbose: false });
  assert(app.server.port > 0 && app.server.port !== 8399);
  await app.jobProcessor.stop();
  await app.spaceRuntimeService.ready();
  assert(service);
  app.db.updateGlobalSettings({ neo: { packs: ['life-admin'] } });
  await app.db.createSession({ id: owner, title: 'Synthetic fact check', workspacePath: run, createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  const db = app.db.getDatabase();
  new NeoRepository(db).reserveBinding({ sessionId: owner, kind: 'neo', projectId: null });
  const store = new NeoAskTodoRepository(db);
  const at = Date.now();
  store.openMatter({ id: 'ask', sessionId: owner, projectId: null, originMessageId: null, title: 'Stale facts', request: 'Let facts retire a card', createdAt: at });
  const check = { pack: 'core', kind: 'evidence', params: { path: join(run, 'facts.txt') } };
  const previous = store.addTodo('previous', 'ask', { title: 'Previous worker task', doneWhen: 'Reported', check, instruction: null, named: null }, at);
  store.updateTodo(previous, { state: 'done' }, at + 1);
  const waiting = store.addTodo('waiting', 'ask', { title: 'Continue after the obsolete question', doneWhen: 'Observed', check: { ...check, params: { path: join(run, 'later.txt') } }, instruction: null, named: null }, at + 2);
  ws = new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`, {
    headers: { authorization: `Bearer ${await readLocalCredential()}` },
  } as unknown as string[]);
  await new Promise<void>((done, fail) => { ws!.onopen = () => done(); ws!.onerror = () => fail(new Error('WebSocket open failed')); });
  if (process.argv.includes('--cancel-cards')) {
    const { choiceCard } = await import('../../../packages/daemon/src/lib/neo/human-card.ts');
    const { neoRuleProposalCard } = await import('../../../packages/daemon/src/lib/neo/rule-proposal-text.ts');
    const { neoProposalCard } = await import('../../../packages/daemon/src/lib/neo/proposal-text.ts');
    const { neoOverdueCard } = await import('../../../packages/daemon/src/lib/neo/attention/overdue-card.ts');
    const { codingIssueCard } = await import('../../../packages/daemon/src/lib/neo/packs/coding/issue-card.ts');
    const { codingPrAdriftCard } = await import('../../../packages/daemon/src/lib/neo/packs/coding/pr-adrift-card.ts');
    const url = 'https://github.com/example/project/pull/42';
    const yesno = { kind: 'yesno', multiple: false, options: null, noLabel: null, yesLabel: null } as const;
    const sourceSession = { adapter: 'hyperneo', id: 'worker', provider: 'Synthetic', name: 'Worker', label: 'Worker', link: null } as const;
    const cards = {
      choice: choiceCard('When should the report be ready?', ['Today', 'Tomorrow']),
      multiple: { ...choiceCard('Which sections should I include?', ['Summary', 'Charts']), multiple: true },
      reply: { ...yesno, kind: 'reply', text: 'What should the report cover?' },
      yesno: { ...yesno, text: 'Include the appendix?' },
      relay: { ...choiceCard('Which format should I use?', ['PDF', 'Markdown']), sourceSession },
      approval: { ...choiceCard('Approve the release?', ['Approve']), cause: NEO_BUTTON_ONLY },
      action: { ...choiceCard('Send the draft?', ['Send', 'Decline']), action: { kind: 'send', app: 'Mail', summary: 'Send the draft', call: { tool: 'press_key', args: { key: 'Return' } } } },
      site: { ...choiceCard('Allow access to example.org?', ['Allow', 'Decline']), cause: 'desktop-site', subject: { app: 'Browser', site: 'example.org' } },
      merge: { ...choiceCard('Merge the project update?', ['Merge']), cause: 'coding-merge-signoff', subject: { params: { url, reviewed: 'yes', checks: '3', head: 'abc123def456' } } },
      signoff: { ...choiceCard('Sign off on the design?', ['Sign']), cause: 'plan-signoff' },
      scope: { ...choiceCard('Limit sign-off to the design?', ['Stop at the design']), cause: 'plan-design-scope' },
      rule: neoRuleProposalCard([], { add: ['Use metric units.'] }),
      preference: { ...choiceCard('Use compact reports?', ['Apply', 'Keep current setting']), cause: 'setting-proposal' },
      proposal: { ...yesno, ...neoProposalCard('Prepare a weekly report', null, null, null), yesLabel: 'Start', noLabel: 'Skip' },
      desktop: { ...yesno, ...neoProposalCard('Review the agenda', null, 'Calendar', null), yesLabel: 'Start', noLabel: 'Skip' },
      archive: { ...choiceCard('Archive the finished session?', ['Archive']), archive: { refs: [{ adapter: 'hyperneo', id: 'worker' }] } },
      setup: { ...choiceCard('Set up Codex?', ['Set up Codex', 'Keep current setup']), cause: 'codex-setup' },
      step: neoOverdueCard('neo_turn_overdue', waiting.id, { title: 'Prepare report', reason: 'worker' }),
      matter: neoOverdueCard('neo_ask_turn_overdue', 'matter', { title: 'Prepare report', reason: 'ask_finished' }),
      message: neoOverdueCard('neo_message_turn_overdue', 'message', { title: 'Review report', reason: 'message_unanswered' }),
      issues: codingIssueCard('github.com', 'example/project', 'example/project', [{ number: 12, since: 1 }])!.draft,
      pull: codingPrAdriftCard(url, 'Refresh report', 'a'.repeat(40)),
    } as const;
    const { NeoTodoSessionRepository } = await import('../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts');
    const links = new NeoTodoSessionRepository(db);
    await app.db.createSession({ id: sourceSession.id, title: 'Report worker', workspacePath: run, createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0 } });
    const task = store.addTodo('report', 'ask', { title: 'Write report', doneWhen: 'Delivered', check: null, instruction: 'Write report', named: null }, at);
    links.bind(task.id, sourceSession, at);
    store.updateTodo(task, { state: 'doing', startedAt: at }, at);
    for (const [id, draft] of Object.entries(cards)) {
      store.askQuestion(id, 'ask', { ...draft, ...(id === 'relay' ? { todoId: task.id, todos: [task.id] } : { todos: id === 'choice' ? [waiting.id] : [] }) }, at);
      if (id === 'relay') store.questionAnswers.bind(id, task.id, sourceSession);
    }
    const pair = await rpc('device.pair.create', { kind: 'human', name: 'Card browser' });
    assert(pair.code);
    const { verifyAnsweredCardsWeb } = await import('./answered-card-records-web.ts');
    await verifyAnsweredCardsWeb(app, run, 'en', 'reference', pair.code, 'cancel-cards-web.mjs');
    for (const questionId of Object.keys(cards)) {
      const { question } = await rpc('neo.question.get', { questionId });
      assert.equal(question?.state, 'retired', questionId);
      assert.equal(question.answer, null);
      assert.equal(question.answeredAt, null);
      assert.equal(question.answeredBy, null);
      assert.equal(question.action?.outcome, undefined);
      assert.equal(app.db.getJobQueueRepo().listActiveByPayload('mailbox', {
        'to.sessionId': owner, messageUuid: 'neo-question-retired:' + questionId,
      }).length, 1);
    }
    assert.equal(store.getTodo(waiting.id)?.blockedBy, 'held');
    await service.deliverQuestionAnswers();
    await service.deliverQuestionAnswers();
    const notices = links.inputs.list(task.id).filter(input => input.message.includes('Do not ask again'));
    assert.equal(notices.length, 1, JSON.stringify(store.questionAnswers.list('relay')));
    const held = store.askQuestion('held-action', 'ask', { ...cards.action, sourceSession, todoId: task.id }, Date.now());
    store.questionAnswers.bind(held.id, task.id, sourceSession);
    const questionId = held.id;
    assert((await rpc('neo.question.hold', { questionId, held: true, requestId: crypto.randomUUID() })).ok);
    assert((await rpc('neo.question.discard', { questionId, reason: 'Cancelled' })).ok);
    await service.deliverQuestionAnswers(questionId);
    await service.deliverQuestionAnswers();
    const closed = store.getQuestion(questionId)!;
    assert.equal(closed.state, 'retired');
    assert.equal(closed.answer, null);
    assert.equal(closed.action?.outcome, undefined);
    assert.equal(links.inputs.list(task.id).filter(input => input.message.includes('declined to answer question held-action')).length, 1);
    console.log('PASS: held desktop action declined, one worker notice, no input outcome');
    console.log('PASS: cancelled cards without answers, one notice each:', Object.keys(cards).length);
  } else if (process.argv.includes('--file-verdict')) {
    const path = check.params.path;
    const requiredLine = 'Verdict: PASS';
    const cutoff = new Date(at - 60_000);
    const stale = new Date(at - 120_000);
    const put = (text: string, modified: Date) => {
      writeFileSync(path, text);
      utimesSync(path, modified, modified);
    };
    put('Verdict: FAIL\n', stale);
    const opened = await rpc('neo.question.ask', {
      askId: 'ask', kind: 'choice', options: ['Retry the run'], text: 'What should we do if the current run fails?',
      retireWhen: { ...check, params: { path, requiredLine, modifiedAfter: cutoff.toISOString() } },
    });
    assert(opened.ok && opened.question, JSON.stringify(opened));
    const questionId = opened.question.id;
    const observe = async (expected: 'open' | 'retired') => {
      await service!.sweepPacks();
      const receipt = await rpc('neo.question.get', { questionId });
      assert.equal(receipt.question?.state, expected);
      assert.equal(receipt.question?.answer, null);
      return receipt.question;
    };
    await observe('open');
    put(`${requiredLine}\n`, stale);
    await observe('open');
    put(`Verdict: FAIL\nExpected ${requiredLine}\n`, new Date(at));
    await observe('open');
    put(`${requiredLine}\nVerdict: FAIL\n`, new Date(at));
    await observe('open');
    put(`Run complete\r\n${requiredLine}\r\n\r\n`, new Date(at));
    const retired = await observe('retired');
    assert(retired?.retiredReason?.includes(requiredLine), retired?.retiredReason ?? 'No retirement evidence');
    console.log('PASS: four stale or failed verdicts kept the card open; one current PASS retired it without an answer.');
  } else if (process.argv.includes('--pending-approval')) {
    const todo = store.updateTodo(waiting, { state: 'doing', startedAt: at + 3 }, at + 3);
    const card = store.askQuestion('approval', 'ask', {
      text: 'Pay now', kind: 'choice', options: ['Approve', "Don't approve"],
      multiple: false, noLabel: null, yesLabel: null, todoId: todo.id,
      action: { kind: 'payment', app: 'com.example.fixture', summary: 'Pay now', call: { tool: 'click', args: { element_token: 'fixture' } } },
    }, Date.now());
    writeFileSync(join(run, 'later.txt'), 'Written before the last step.');
    const observe = async () => {
      await service!.todoRunner.checkNow([todo.id], (message, error) => { throw new Error(message, { cause: error }); });
      await service!.sweepPacks();
      const { entry } = await rpc('neo.matter.read', { matterId: 'ask' });
      return {
        card: entry?.questions.find(({ id }) => id === card.id)?.state,
        todo: entry?.todos.find(({ id }) => id === todo.id)?.state,
      };
    };
    const pending = await observe();
    const again = await observe();
    const declined = await rpc('neo.question.answer', { questionId: card.id, answer: ["Don't approve"] });
    const closed = await observe();
    const observed = { pending, again, declined: declined.ok, closed };
    receipts.push(observed);
    assert.deepEqual(observed, {
      pending: { card: 'open', todo: 'blocked' },
      again: { card: 'open', todo: 'blocked' },
      declined: true,
      closed: { card: 'answered', todo: 'done' },
    });
    console.log('PASS: a passed check leaves a pending desktop approval open and its todo unfinished until the human answers.');
  } else if (process.argv.includes('--standalone-merge-card')) {
    const url = 'https://github.com/example/project/pull/88';
    const head = 'a'.repeat(40);
    const pr = join(run, 'pr.json');
    writeFileSync(pr, JSON.stringify({ url, headRefOid: head, state: 'OPEN' }));
    writeFileSync(join(run, 'bin/gh'), `#!/bin/sh
if [ "$*" = "api --hostname github.com --paginate --slurp repos/example/project/issues/88/labels" ]; then
  exec cat "${run}/approval-labels.json"
fi
if [ "$1 $2 $3 $4 $5" = "pr view ${url} --json url,headRefOid,state" ]; then
  exec cat "${pr}"
fi
if [ "$*" = "pr view ${url} --json body,files,labels,changedFiles,headRefOid,baseRefOid" ]; then
  echo '{"body":"","files":[{"path":"README.md"}],"labels":[],"changedFiles":1}'
  exit 0
fi
exit 1
`, { mode: 0o700 });
    const mcp = createOperationMcpHandler(
      () => app!.sessionManager.getOperationRegistry(), () => ({ sessionId: owner, role: 'neo' })
    );
    const input = {
      kind: 'choice', text: 'Merge the standalone project change?', options: ['Merge'], buttonOnly: true,
      intent: { pack: 'coding', kind: 'merge_approval' },
      retireWhen: { pack: 'coding', kind: 'pr_merged', params: { urls: [url], head } },
    };
    const ask = async (proposal: unknown = input): Promise<Receipt> => {
      const response = await mcp({ name: 'neo.question.ask', input: proposal });
      assert(!response.isError, JSON.stringify(response));
      const result = JSON.parse((response.content[0] as { text: string }).text) as Receipt;
      receipts.push({ name: 'neo.question.ask', proposal, result });
      return result;
    };
    assert.match((await ask({ ...input, askId: 'ask' })).reason ?? '', /merge_card_scope_conflict/);
    assert.match((await ask({ ...input, todoId: waiting.id })).reason ?? '', /merge_card_scope_conflict/);
    const labels = join(run, 'approval-labels.json');
    assert.match((await ask()).reason ?? '', /merge_card_labels_unreadable/);
    writeFileSync(labels, '[[],[{"name":"human-merge"}]]');
    assert.match((await ask()).reason ?? '', /merge_signoff_is_daemon_owned/);
    writeFileSync(labels, '[[]]');
    const opened = await ask();
    assert(opened.ok && opened.question, JSON.stringify(opened));
    assert.equal(opened.question.askId, undefined);
    assert.equal(opened.question.todoId, undefined);
    assert.equal(opened.question.sessionId, owner);
    assert.equal(opened.question.discardAction, true);
    assert.equal((await ask()).question?.id, opened.question.id);
    const retire = await mcp({ name: 'neo.question.retire', input: { questionId: opened.question.id, reason: 'Agent request' } });
    assert.match(JSON.stringify(retire), /human_decision_required/);
    const answer = { questionId: opened.question.id, answer: 'Merge' };
    const pushedHead = 'b'.repeat(40);
    writeFileSync(pr, JSON.stringify({ url, headRefOid: pushedHead, state: 'OPEN' }));
    assert.match((await rpc('neo.question.answer', answer)).reason ?? '', /question_superseded/);
    const expired = await rpc('neo.question.get', { questionId: opened.question.id });
    assert.equal(expired.question?.state, 'retired');
    assert.equal(expired.question?.answer, null);
    assert.match((await ask()).reason ?? '', /merge_card_stale_head/);
    const updated = { ...input, retireWhen: { ...input.retireWhen, params: { urls: [url], head: pushedHead } } };
    const reissued = await ask(updated);
    assert(reissued.ok && reissued.question);
    writeFileSync(pr, '{}');
    assert.match((await rpc('neo.question.answer', { ...answer, questionId: reissued.question.id })).reason ?? '', /merge_card_head_unreadable/);
    assert.match((await ask(updated)).reason ?? '', /merge_card_head_unreadable/);
    const discarded = await rpc('neo.question.discard', { questionId: reissued.question.id, reason: 'Wrong approval' });
    assert(discarded.ok);
    const closed = await rpc('neo.question.get', { questionId: reissued.question.id });
    assert.equal(closed.question?.answer, null);
    assert.equal(closed.answeredByHuman, false);
    assert.match(closed.question?.retiredReason ?? '', /The human declined to answer: Wrong approval/);
    assert.equal(app.db.getJobQueueRepo().listActiveByPayload('mailbox', {
      'to.sessionId': owner, messageUuid: `neo-question-retired:${reissued.question.id}`,
    }).length, 1);
    writeFileSync(pr, JSON.stringify({ url: 'https://github.com/example/project/pull/89', headRefOid: pushedHead, state: 'OPEN' }));
    assert.match((await ask(updated)).reason ?? '', /merge_card_scope_conflict/);
    writeFileSync(pr, JSON.stringify({ url, headRefOid: pushedHead, state: 'OPEN' }));
    const original = await ask(updated);
    assert(original.question);
    const revised = { ...updated, options: ['Merge', 'Wait'] };
    const previous = await ask(revised);
    assert(previous.question);
    assert.deepEqual(previous.question.options, revised.options);
    assert.equal((await ask(revised)).question?.id, previous.question.id);
    writeFileSync(pr, JSON.stringify({ url, headRefOid: head, state: 'OPEN' }));
    const replacement = await ask();
    assert(replacement.question);
    const checkRetired = async (questionId: string) => {
      const result = await rpc('neo.question.get', { questionId });
      assert.equal(result.question?.state, 'retired');
      assert.equal(result.question.answer, null);
      assert.equal(result.answeredByHuman, false);
    };
    await checkRetired(original.question.id);
    await checkRetired(previous.question.id);
    writeFileSync(pr, JSON.stringify({ url, headRefOid: pushedHead, state: 'OPEN' }));
    await service.sweepPacks();
    await checkRetired(replacement.question.id);
    const redirect = await ask(updated);
    assert(redirect.question);
    const questionId = redirect.question.id;
    const reply = async (content: string) => {
      const messageId = crypto.randomUUID();
      const sent = await rpc('neo.message.send', {
        sessionId: owner, requestId: messageId, content,
        replyTo: { kind: 'question', id: questionId },
      });
      assert(sent.ok, JSON.stringify(sent));
      const sdkId = app.db.getSDKMessageRepo().findMessageIdByUuid(owner, messageId);
      assert(sdkId);
      await app.db.writeSDKMessage('updateMessageStatus', [sdkId], 'consumed');
      const turn = createOperationMcpHandler(
        () => app!.sessionManager.getOperationRegistry(),
        () => ({ sessionId: owner, role: 'neo', consumedInputIds: [messageId] })
      );
      const withdraw = async (reason: string) => {
        const response = await turn({ name: 'neo.question.retire', input: { questionId, messageId, reason } });
        receipts.push({ name: 'neo.question.retire', response });
        return JSON.stringify(response);
      };
      return { messageId, turn, withdraw };
    };
    for (const content of [
      'Update the changelog and merge',
      "Correct me if I'm wrong, CI is green, ship it",
      'Fix CI before merging, then approve it',
      '\u5148\u6539\u56fe\u6807\uff0c\u7136\u540e\u5408\u5e76',
      'Is CI green?', 'Looks good', 'Change looks good', 'Fix is ready', 'Do not change the icon',
      '\u6539\u597d\u4e86\uff0c\u5408\u5e76\u5427',
      '\u66f4\u65b0\u4e86\u6587\u6863\uff0c\u53ef\u4ee5\u5408\u5e76\u4e86',
      '\u628a\u56fe\u6807\u6539\u597d\u4e86\uff0c\u5408\u5e76\u5427',
      '\u5148\u66f4\u65b0\u4e86\u6587\u6863\uff0c\u53ef\u4ee5\u5408\u5e76\u4e86',
    ]) {
      const query = await reply(content);
      assert.match(await query.withdraw(`Change the icon first. The human said “${content}”.`), /human_decision_required/);
      assert.equal((await rpc('neo.question.get', { questionId })).question?.state, 'open');
    }
    const { messageId, turn, withdraw } = await reply('Please fix CI before merging');
    const reason = 'The human said “Please fix CI before merging”.';
    assert.match(JSON.stringify(await mcp({ name: 'neo.question.retire', input: { questionId, messageId, reason } })), /unknown_message/);
    assert.match(await withdraw('The human said “Change the title”.'), /quote_missing/);
    assert.equal((await rpc('neo.question.get', { questionId })).question?.state, 'open');
    assert.match(await withdraw(reason), /retired/);
    await checkRetired(questionId);
    const current = await ask(updated);
    assert(current.ok && current.question);
    const wrongCard = await turn({ name: 'neo.question.retire', input: { questionId: current.question.id, messageId, reason } });
    assert.match(JSON.stringify(wrongCard), /message_mismatch/);
    const gate = () => decideCodingDaemonMerge({
      ok: true, head: pushedHead, state: 'OPEN', draft: false, mergeable: 'MERGEABLE', passingCommitStatus: true,
      requiredCi: { head: pushedHead, green: true, count: 1 }, threads: { head: pushedHead, unresolved: 0 },
      reviews: [], files: [], labels: ['human-merge'],
    }, { mergeBy: 'daemon', mergePolicy: 'ci_only', humanSignoff: ['label:human-merge'] });
    assert.equal(gate().kind, 'needs_human_signoff');
    if (process.argv.includes('--web')) {
      const pair = await rpc('device.pair.create', { kind: 'human', name: 'Synthetic standalone approval browser' });
      assert(pair.ok && pair.code);
      const { verifyAnsweredCardsWeb } = await import('./answered-card-records-web.ts');
      await verifyAnsweredCardsWeb(app, run, 'en', 'standalone', pair.code, 'merge-card-discard-web.mjs');
    } else {
      assert((await rpc('neo.question.answer', { ...answer, questionId: current.question.id })).ok);
    }
    const accepted = await rpc('neo.question.get', { questionId: current.question.id });
    assert.deepEqual(accepted.question?.answer, ['Merge']);
    assert.equal(accepted.question?.retireWhen?.params.head, pushedHead);
    assert.equal(accepted.answeredByHuman, true);
    assert.equal(gate().kind, 'needs_human_signoff');
    const conflict = await ask(updated);
    assert(conflict.question);
    store.addTodo('tracking-started', 'ask', {
      title: 'Track the project change', doneWhen: 'Merged', check: updated.retireWhen, instruction: null, named: null,
    }, Date.now());
    assert.match((await ask(updated)).reason ?? '', /merge_card_untracked/);
    if (process.argv.includes('--web')) {
      const pair = await rpc('device.pair.create', { kind: 'human', name: 'Synthetic refused answer browser' });
      assert(pair.ok && pair.code);
      const { verifyAnsweredCardsWeb } = await import('./answered-card-records-web.ts');
      await verifyAnsweredCardsWeb(app, run, 'zh-Hans', 'refusal', pair.code, 'merge-card-discard-web.mjs');
    }
    assert.match((await rpc('neo.question.answer', { ...answer, questionId: conflict.question.id })).reason ?? '', /merge_card_scope_conflict/);
    assert.equal((await rpc('neo.question.get', { questionId: conflict.question.id })).question?.answer, null);
    store.addTodo('design', 'ask', {
      title: 'Design', plan: true, doneWhen: 'Merged', check: updated.retireWhen, instruction: null, named: null,
    }, Date.now());
    assert.match((await rpc('neo.question.answer', { ...answer, questionId: conflict.question.id })).reason ?? '', /plan_signoff_is_daemon_owned/);
    await checkRetired(conflict.question.id);
    console.log('PASS: standalone approval scoped to its Neo, current head verified, stale card retired, unreadable head refused, and discard records no answer.');
  } else if (process.argv.includes('--ui-card-admission')) {
    const url = 'https://github.com/example/project/pull/77';
    const retireWhen = { pack: 'coding', kind: 'pr_merged', params: { urls: [url] } };
    const todo = store.addTodo('ui-card-pr', 'ask', {
      title: 'Track the linked PR', doneWhen: 'Merged', check: retireWhen, instruction: null, named: null,
    }, at);
    const pr = join(run, 'pr.json');
    const files = [{ path: 'Panel.tsx' }];
    writeFileSync(pr, JSON.stringify({ files, changedFiles: 1 }));
    writeFileSync(join(run, 'bin/gh'), `#!/bin/sh
if [ "$*" = "pr view ${url} --json body,files,labels,changedFiles,headRefOid,baseRefOid" ]; then
  exec cat "${pr}"
fi
case "$*" in
  *CodingCompose*"${'a'.repeat(40)}:Large.kt"*)
    echo '{"data":{"repository":{"f0":{"text":"partial","isTruncated":true}}}}'
    exit 0 ;;
  *CodingCompose*"${'a'.repeat(40)}:Binary.kt"*)
    echo '{"data":{"repository":{"f0":{"text":null,"isTruncated":false}}}}'
    exit 0 ;;
  *CodingMergeFiles*) exec cat "${pr}.pages" ;;
  *CodingCompose*"${'b'.repeat(40)}:Greeting.kt"*)
    echo '{"data":{"repository":{"f0":{"text":"@Composable fun Greeting() {}","isTruncated":false}}}}'
    exit 0 ;;
esac
exit 1
`, { mode: 0o700 });
    const input = { askId: 'ask', kind: 'choice', todoId: todo.id, options: ['Yes', 'Later'] };
    const review = { ...input, text: 'Please review the changes', nonApprovalPurpose: 'Change review' };
    const rejected = await rpc('neo.question.ask', review);
    assert.match(rejected.reason ?? '', /ui_screenshots_required/);
    const revision = { headRefOid: 'a'.repeat(40), baseRefOid: 'b'.repeat(40) };
    const nodes = [{ path: 'Greeting.kt', changeType: 'DELETED' }];
    writeFileSync(pr + '.pages', JSON.stringify([{ data: { repository: { pullRequest: {
      ...revision, files: { nodes, pageInfo: { hasNextPage: false, endCursor: null } },
    } } } }]));
    for (const listed of [nodes, [{ path: 'Greeting.kt' }], [], ...['Large.kt', 'Binary.kt'].map(
      path => [{ path, changeType: 'MODIFIED' }]
    )]) {
      writeFileSync(pr, JSON.stringify({ ...revision, files: listed, changedFiles: 1 }));
      const result = await rpc('neo.question.ask', review);
      assert.match(result.reason ?? '', /ui_screenshots_required/, JSON.stringify(result));
    }
    writeFileSync(pr, JSON.stringify({ files, changedFiles: 1 }));
    const directReview = {
      askId: 'ask', kind: 'choice', options: input.options, retireWhen: check, nonApprovalPurpose: 'Visual feedback',
    };
    const natural = await rpc('neo.question.ask', {
      ...directReview, text: 'Could you take a look at the UI?',
    });
    const context = await rpc('neo.question.ask', {
      ...directReview, text: 'Please review the changes', document: 'The UI is updated.',
    });
    const leadIns = [];
    for (const text of [
      'Hey, please review the UI',
      'When you have time, review the UI',
      "I'd like you to review the UI",
      '\u754c\u9762\u6539\u597d\u4e86\uff0c\u8bf7\u5ba1\u9605',
    ]) {
      leadIns.push(await rpc('neo.question.ask', { ...directReview, text }));
    }
    assert.match(natural.reason ?? '', /ui_screenshots_required/);
    assert.match(context.reason ?? '', /ui_screenshots_required/);
    for (const receipt of leadIns) assert.match(receipt.reason ?? '', /ui_screenshots_required/);
    assert.equal((await rpc('neo.matter.read', { matterId: 'ask' })).entry?.questions.length, 0);
    const decision = await rpc('neo.question.ask', {
      ...input,
      text: 'When should we ask someone to review the UI?',
      document: `Context: the review for ${url} is complete.`,
      nonApprovalPurpose: 'Release timing',
      options: ['Decide now', 'Review after release'],
    });
    assert(decision.ok && decision.question, JSON.stringify(decision));
    const shown = await rpc('neo.question.get', { questionId: decision.question.id });
    assert.equal(shown.question?.state, 'open');
    assert((await rpc('neo.question.answer', { questionId: decision.question.id, answer: 'Decide now' })).ok);
    writeFileSync(pr, JSON.stringify({ files, changedFiles: 1, body: '![View](https://example.org/view.png)' }));
    const accepted = await rpc('neo.question.ask', review);
    assert.equal(accepted.question?.state, 'open', JSON.stringify(accepted));
    console.log(`PASS: 1 decision opened and was answered, ${8 + leadIns.length} UI reviews refused, 1 UI review opened with a screenshot.`);
  } else if (process.argv.includes('--merge-card')) {
    const url = 'https://github.com/example/project/pull/78';
    const head = 'a'.repeat(40);
    const retireWhen = { pack: 'coding', kind: 'pr_merged', params: { urls: [url], head } };
    store.openMatter({ id: 'merge', sessionId: owner, projectId: null, originMessageId: null, title: 'Merge the project change', request: 'Track the pull request', createdAt: at });
    const tracked = store.addTodo('tracked', 'merge', { title: 'Track project change', doneWhen: 'Merged', check: retireWhen, instruction: null, named: null }, at);
    const tracking = new CodingTodoPrRepository(db);
    const pr = { url, head, state: 'OPEN', checks: 'passing', review: 'approved', title: 'Project change', blockers: [] } as const;
    const intent = { pack: 'coding', kind: 'merge_approval' };
    const input = { askId: 'ask', kind: 'choice', text: 'Merge project change?', options: ['Merge'], buttonOnly: true, intent, retireWhen };
    const oldCheck = { ...retireWhen, params: { urls: [url] } };
    const localizedMerge = '\u5408\u5e76';
    const legacy = store.askQuestion('legacy', 'ask', { text: input.text, kind: 'choice', options: [localizedMerge], multiple: false, noLabel: null, yesLabel: null, cause: NEO_BUTTON_ONLY, retireWhen: oldCheck }, at);
    const mcp = createOperationMcpHandler(
      () => app!.sessionManager.getOperationRegistry(), () => ({ sessionId: owner, role: 'neo' })
    );
    const discardInput = { questionId: legacy.id, reason: 'Misplaced pull request approval card' };
    const shown = (await rpc('neo.matter.read', { matterId: 'ask' })).entry?.questions.find((question) => question.id === legacy.id);
    assert.equal(shown?.discardAction, true, 'the server must declare the discard action');
    const unboundAnswer = await rpc('neo.question.answer', { questionId: legacy.id, answer: localizedMerge });
    assert.match(unboundAnswer.reason ?? '', /merge_card_identity/);
    const agentDiscard = await mcp({ name: 'neo.question.discard', input: discardInput });
    assert.equal(agentDiscard.isError, true);
    receipts.push({ agentDiscard });
    const retired = await rpc('neo.question.retire', { questionId: legacy.id, reason: 'Wrong matter' });
    assert.match(JSON.stringify(retired), /human_decision_required/);
    const note = { askId: 'ask', kind: 'choice', text: 'Confirm the note?', options: ['Confirm note'], retireWhen: oldCheck };
    const labels = join(run, 'labels.json');
    writeFileSync(join(run, 'bin/gh'), `#!/bin/sh
if [ "$*" = "api --hostname github.com --paginate --slurp repos/example/project/issues/78/labels" ]; then
  exec cat "${labels}"
fi
if [ "$1 $2 $3 $4 $5" = "pr view ${url} --json url,headRefOid,state" ]; then
  echo '{"url":"${url}","headRefOid":"${head}","state":"OPEN"}'
  exit 0
fi
if [ "$*" = "pr view ${url} --json body,files,labels,changedFiles,headRefOid,baseRefOid" ]; then
  echo '{"body":"![View](https://example.org/view.png)","files":[{"path":"README.md"}],"labels":[],"changedFiles":1}'
  exit 0
fi
exit 1
`, { mode: 0o700 });
    writeFileSync(labels, JSON.stringify([[], [{ name: 'human-merge' }]]));
    const ordinaryMerge = { ...note, text: 'Merge this PR?', options: ['Yes'] };
    const qa = { ...note, nonApprovalPurpose: 'Phone QA', text: 'Did the phone check pass?', options: ['Passed'] };
    for (const draft of [
      ordinaryMerge,
      { ...note, askId: 'merge', todoId: tracked.id, retireWhen: undefined },
      { ...ordinaryMerge, askId: 'merge', retireWhen: check },
      { ...qa, text: 'May I proceed with merging?', options: ['Yes'] },
      { ...qa, text: ordinaryMerge.text },
      { ...qa, document: 'Reply Yes to approve the merge.' },
      { ...qa, options: ['Merge'] },
    ]) {
      const refused = await rpc('neo.question.ask', draft);
      assert.match(refused.reason ?? '', /merge_approval/, JSON.stringify(refused));
    }
    writeFileSync(labels, 'unavailable');
    const phone = await rpc('neo.question.ask', qa);
    assert(phone.ok && phone.question);
    assert((await rpc('neo.question.answer', { questionId: phone.question.id, answer: 'Passed' })).ok);
    assert.equal(tracking.mergeConsent(url, head), undefined);
    writeFileSync(labels, '[[]]');
    console.log('PASS: 7 ordinary approval attempts refused, phone QA answered without label access or merge consent.');
    const plain = await rpc('neo.question.ask', note);
    assert(plain.ok && plain.question, 'a headless PR retirement check must allow an ordinary choice');
    assert.equal(plain.question.discardAction, true);
    assert((await rpc('neo.question.answer', { questionId: plain.question.id, answer: 'Confirm note' })).ok);
    const linked = await rpc('neo.question.ask', { ...note, askId: 'merge', todoId: tracked.id, retireWhen: undefined, buttonOnly: true });
    assert(linked.ok && linked.question, 'a PR todo check must not turn its linked choice into an approval');
    assert.equal(linked.question.discardAction, true);
    assert((await rpc('neo.question.answer', { questionId: linked.question.id, answer: 'Confirm note' })).ok);
    const choice = store.askQuestion('choice', 'merge', {
      text: 'When?', kind: 'choice', options: ['Tonight', 'Later'], multiple: false,
      noLabel: null, yesLabel: null, todoId: tracked.id,
    }, at);
    const card = (await rpc('neo.matter.read', { matterId: 'merge' })).entry?.questions.find(q => q.id === choice.id);
    assert.equal(card?.discardAction, true);
    assert((await rpc('neo.question.discard', { questionId: choice.id, reason: 'Discard requested from the card' })).ok);
    const after = (await rpc('neo.matter.read', { matterId: 'merge' })).entry!;
    const todo = after.todos.find(t => t.id === tracked.id);
    assert(todo && todo.state !== 'done' && todo.state !== 'removed');
    const noticesForChoice = app.db.getJobQueueRepo().listActiveByPayload('mailbox', {
      'to.sessionId': owner, messageUuid: 'neo-question-retired:choice',
    });
    assert.equal(noticesForChoice.length, 1);
    assert.match(JSON.stringify(noticesForChoice[0].payload), /declined to answer question choice/);
    console.log('PASS: ordinary choice removed, linked todo still live, one owner notice.');
    const legacyLinked = store.askQuestion('legacy-linked', 'merge', {
      text: note.text, kind: 'choice', options: note.options, cause: NEO_BUTTON_ONLY,
      multiple: false, noLabel: null, yesLabel: null, todoId: tracked.id, retireWhen: oldCheck,
    }, at);
    const legacyLinkedRead = await rpc('neo.question.get', { questionId: legacyLinked.id });
    assert.equal(legacyLinkedRead.question?.state, 'open');
    assert.equal(legacyLinkedRead.question.discardAction, true);
    assert((await rpc('neo.question.answer', { questionId: legacyLinked.id, answer: 'Confirm note' })).ok);
    const ordinaryAsked = await rpc('neo.question.ask', { ...note, buttonOnly: true });
    assert(ordinaryAsked.ok && ordinaryAsked.question);
    const ordinary = ordinaryAsked.question;
    const ordinaryRead = await rpc('neo.question.get', { questionId: ordinary.id });
    assert.equal(ordinaryRead.question?.state, 'open');
    assert.equal(ordinaryRead.question?.discardAction, true);
    const ordinaryInput = { ...discardInput, questionId: ordinary.id };
    assert.match((await rpc('neo.question.retire', ordinaryInput)).reason ?? '', /human_decision_required/);

    for (const [key, value] of Object.entries({ mergeBy: 'daemon', mergePolicy: 'ci_only', humanSignoff: ['label:human-merge'] })) {
      assert((await rpc('pack.preferences.set', { pack: 'coding', scope: { kind: 'repo', key: 'example/project' }, key, value })).ok);
    }
    const ledger = new CodingPrLedgerRepository(db);
    const policyBefore = ledger.policy('example/project');
    const gate = () => decideCodingDaemonMerge({
      ok: true, head, state: 'OPEN', draft: false, mergeable: 'MERGEABLE', passingCommitStatus: true,
      requiredCi: { head, green: true, count: 1 }, threads: { head, unresolved: 0 },
      reviews: [], files: [], labels: ['human-merge'],
    }, ledger.policy('example/project'));
    const gateBefore = gate();
    assert.equal(gateBefore.kind, 'needs_human_signoff');
    if (process.argv.includes('--web')) {
      const pair = await rpc('device.pair.create', { kind: 'human', name: 'Synthetic merge card browser' });
      assert(pair.ok && pair.code);
      const { verifyAnsweredCardsWeb } = await import('./answered-card-records-web.ts');
      await verifyAnsweredCardsWeb(app, run, 'en', 'reference', pair.code, 'merge-card-discard-web.mjs');
    } else {
      assert((await rpc('neo.question.discard', discardInput)).ok);
    }
    const ordinaryOpen = await rpc('neo.question.get', { questionId: ordinary.id });
    assert.equal(ordinaryOpen.question?.state, 'open');
    assert.equal(ordinaryOpen.question?.answer, null);
    assert((await rpc('neo.question.discard', ordinaryInput)).ok);
    const removed = await rpc('neo.question.get', { questionId: ordinary.id });
    assert.equal(removed.question?.state, 'retired');
    assert.equal(removed.question.answer, null);
    assert.equal(removed.question.discardAction, undefined);
    assert.match(removed.question.retiredReason ?? '', /declined to answer/);
    const discardedRead = await rpc('neo.question.get', { questionId: legacy.id });
    assert.equal(discardedRead.question?.state, 'retired');
    assert.equal(discardedRead.question?.answer, null);
    assert.equal(discardedRead.question?.answeredAt, null);
    assert.equal(discardedRead.answeredByHuman, false);
    assert.match(discardedRead.question?.retiredReason ?? '', /The human declined to answer.*(?:Misplaced pull request approval card|Discard requested from the card)/);
    assert.deepEqual(ledger.policy('example/project'), policyBefore);
    assert.deepEqual(gate(), gateBefore);
    assert.match((await rpc('neo.question.discard', discardInput)).reason ?? '', /question_closed/);
    const notices = app.db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': owner, messageUuid: 'neo-question-retired:legacy' });
    assert.equal(notices.length, 1);
    assert.match(JSON.stringify(notices[0].payload), /declined to answer question legacy/);
    receipts.push({ gateBefore, gateAfter: gate(), removalNotices: notices.length });

    const missingTracking = await rpc('neo.question.ask', input);
    assert.equal(missingTracking.ok, false);
    assert.match(missingTracking.reason ?? '', /merge_card_untracked:.*neo.todo.edit addUrls.*current head/);
    assert(!(await rpc('neo.matter.read', { matterId: 'ask' })).entry?.questions.some((question) => question.state === 'open'));

    tracking.record(tracked.id, [{ ...pr, blockers: [] }], at);
    const noTodo = await rpc('neo.question.ask', input);
    assert.equal(noTodo.question?.askId, 'merge', 'a foreign askId without a todo cannot determine the card matter');
    assert.equal(noTodo.question?.todoId, tracked.id);
    assert((await rpc('neo.question.discard', { ...discardInput, questionId: noTodo.question.id })).ok);
    const foreignTodo = await rpc('neo.question.ask', { ...input, todoId: waiting.id });
    assert.equal(foreignTodo.question?.askId, 'merge', 'a foreign askId and todoId cannot determine the card matter');
    assert.equal(foreignTodo.question?.todoId, tracked.id);
    assert((await rpc('neo.question.discard', { ...discardInput, questionId: foreignTodo.question.id })).ok);
    const newCard = await rpc('neo.question.ask', { ...input, askId: undefined });
    assert.equal(newCard.question?.askId, 'merge');
    assert.equal(newCard.question?.state, 'open');
    assert.equal(newCard.question?.answer, null);
    const foreignAsk = await rpc('neo.matter.read', { matterId: 'ask' });
    assert(!foreignAsk.entry?.questions.some((question) => question.state === 'open'));

    const withoutHead = await rpc('neo.question.ask', {
      ...input, options: [localizedMerge], retireWhen: oldCheck,
    });
    assert.match(withoutHead.reason ?? '', /merge_card_identity/);
    const withoutIntent = await rpc('neo.question.ask', {
      ...input, options: [localizedMerge], intent: undefined,
    });
    assert.match(withoutIntent.reason ?? '', /merge_card_intent/);
    const invalidHead = await rpc('neo.question.ask', { ...input, retireWhen: { ...retireWhen, params: { urls: [url], head: 'invalid' } } });
    assert.match(invalidHead.reason ?? '', /merge_card_identity/);
    const wrongHead = await rpc('neo.question.ask', { ...input, retireWhen: { ...retireWhen, params: { urls: [url], head: 'b'.repeat(40) } } });
    assert.match(wrongHead.reason ?? '', /merge_card_untracked/);
    tracking.record(waiting.id, [{ ...pr, blockers: [] }], at + 3);
    assert.match((await rpc('neo.question.ask', input)).reason ?? '', /merge_card_ambiguous/);
    const ambiguousAnswer = await rpc('neo.question.answer', { questionId: newCard.question.id, answer: 'Merge' });
    assert.match(ambiguousAnswer.reason ?? '', /merge_card_ambiguous/);
    tracking.record(waiting.id, [], at + 4);
    const nextHead = 'b'.repeat(40);
    tracking.record(tracked.id, [{ ...pr, head: nextHead, blockers: [] }], at + 5);
    assert.match((await rpc('neo.question.ask', input)).reason ?? '', /merge_card_untracked/);
    const staleAnswer = await rpc('neo.question.answer', { questionId: newCard.question.id, answer: 'Merge' });
    assert.equal(staleAnswer.ok, false, 'the old Merge button must refuse after a push');
    assert.match(staleAnswer.reason ?? '', /question_superseded/);
    const expired = await rpc('neo.question.get', { questionId: newCard.question.id });
    assert.equal(expired.question?.state, 'retired');
    assert.equal(expired.question?.answer, null);
    assert.equal(expired.answeredByHuman, false);
    const atNextHead = await rpc('neo.question.ask', {
      ...input, replaces: newCard.question.id, retireWhen: { ...retireWhen, params: { urls: [url], head: nextHead } },
    });
    assert.equal(atNextHead.question?.askId, 'merge');
    assert.equal(atNextHead.question?.state, 'open');
    const retireCurrent = await rpc('neo.question.retire', { questionId: atNextHead.question.id, reason: 'Synthetic latest card' });
    assert.match(retireCurrent.reason ?? '', /human_decision_required/);
    const currentHead = 'c'.repeat(40);
    tracking.record(tracked.id, [{ ...pr, head: currentHead, blockers: [] }], at + 6);
    await service.sweepPacks();
    const autoExpired = await rpc('neo.question.get', { questionId: atNextHead.question.id });
    assert.equal(autoExpired.question?.state, 'retired');
    assert.equal(autoExpired.question?.answer, null);
    const currentCard = await rpc('neo.question.ask', { ...input, retireWhen: { ...retireWhen, params: { urls: [url], head: currentHead } } });
    assert(currentCard.ok && currentCard.question);
    const accepted = await rpc('neo.question.answer', { questionId: currentCard.question.id, answer: 'Merge' });
    assert(accepted.ok && accepted.question);
    assert.deepEqual(accepted.question.answer, ['Merge']);
    assert.equal(accepted.question.retireWhen?.params.head, currentHead);
    assert.deepEqual(gate(), gateBefore);
    console.log('PASS: the Chinese legacy card supports recovery and refuses a headless answer. Typed approval requires a head, and exact-head creation requires intent. Ordinary headless and linked choices accept answers; Web shows Cancel on both cards and both retire without answers, untracked recovery reports the next step, two foreign scopes corrected, legacy, ambiguous and stale consent refused, and a later stale card retired by the sweep. Only the current exact-head answer was recorded. The merge gate still requires human sign-off.');
  } else {
  const invalid = await rpc('neo.question.ask', { askId: 'ask', kind: 'choice', options: ['Continue'], text: 'Missing retirement condition' });
  assert.notEqual(invalid.ok, true);
  assert.match(JSON.stringify(invalid), /retireWhen is required without a linked todo/);
  for (const retireWhen of [
    { pack: 'missing-pack', kind: 'evidence', params: { path: join(run, 'facts.txt') } },
    { pack: 'core', kind: 'evience', params: { path: join(run, 'facts.txt') } },
    { pack: 'core', kind: 'evidence', params: { path: 'relative-facts' } },
  ]) {
    const refused = await rpc('neo.question.ask', { askId: 'ask', kind: 'choice', options: ['Continue'], text: 'Invalid predicate', retireWhen });
    assert.equal(refused.ok, false);
    assert.match(refused.reason!, /^check_(required|refused|unsupported):/);
  }
  assert.equal(store.listQuestions('ask').length, 0);
  const warned = await rpc('neo.question.ask', { askId: 'ask', kind: 'choice', options: ['Use the current pull request'], text: 'Which pull request should we check?', retireWhen: { pack: 'coding', kind: 'pr_merged', params: {} } });
  assert(warned.ok && warned.question);
  assert(warned.records?.some(record => record.startsWith('pr_merged_needs_urls:')));
  assert.equal(warned.question.todoId, undefined);
  const cleanedWarning = await rpc('neo.question.retire', { questionId: warned.question.id, reason: 'Synthetic warning receipt verified; no pending question remains.' });
  assert.equal(cleanedWarning.ok, true);
  receipts.push({ warned, cleanedWarning });
  const uncheckedTodo = store.addTodo('legacy-unchecked', 'ask', { title: 'Legacy unchecked work', doneWhen: 'Old condition', check: null, instruction: null, named: null }, at + 2);
  const unchecked = await rpc('neo.question.ask', { askId: 'ask', todoId: uncheckedTodo.id, kind: 'choice', options: ['Continue'], text: 'Legacy linked card' });
  assert.equal(unchecked.ok, false);
  assert.match(unchecked.reason!, /retire_when_required/);
  const staleLink = await rpc('neo.question.ask', { askId: 'ask', todoId: previous.id, kind: 'choice', options: ['Continue'], text: 'Old worker question' });
  assert.equal(staleLink.ok, false);
  assert.match(staleLink.reason!, /retire_when_required/);
  const created = await rpc('neo.question.ask', { askId: 'ask', todoId: previous.id, kind: 'choice', options: ['Resume the work'], text: 'When will the prerequisite be available?', retireWhen: check });
  assert(created.ok && created.question, JSON.stringify(created));
  assert(!created.question.todoId);
  assert.deepEqual(created.question.retireWhen, check);
  await service.sweepPacks();
  const before = await rpc('neo.question.get', { questionId: created.question.id });
  assert.equal(before.question?.state, 'open');
  const beforeCard = await rpc('neo.matter.read', { matterId: 'ask' });
  assert.equal(beforeCard.entry?.state, 'waiting');
  assert.equal(beforeCard.entry.todos.find(todo => todo.id === waiting.id)?.blockedBy, 'waiting');
  assert.deepEqual(store.getTodo(waiting.id)?.wait, { since: created.question.createdAt });
  writeFileSync(check.params.path, 'The prerequisite is already available.');
  await service.sweepPacks();
  const after = await rpc('neo.question.get', { questionId: created.question.id });
  assert.equal(after.question?.state, 'retired');
  assert.equal(after.question?.retiredReason, `File ${check.params.path} exists.`);
  assert.equal(after.question?.answer, null);
  const afterCard = await rpc('neo.matter.read', { matterId: 'ask' });
  assert.equal(afterCard.entry?.state, 'todo');
  assert.equal(afterCard.entry.todos.find(todo => todo.id === waiting.id)?.blockedBy, null);
  assert.equal(afterCard.entry.questions.find(question => question.id === created.question!.id)?.state, 'retired');
  assert.equal(store.getTodo(waiting.id)?.blockedBy, null);
  assert.equal(store.getTodo(waiting.id)?.state, 'todo');
  const jobs = app.db.getJobQueueRepo();
  const held = (id: string) => jobs.listActiveByPayload('neo_notes', {
    'to.sessionId': owner, messageUuid: `neo-question-retired:${id}`,
  });
  const mailbox = () => jobs.listActiveByPayload('mailbox', { 'to.sessionId': owner });
  const setting = { pack: 'delegation', scope: { kind: 'global', key: '' }, key: 'payment' };
  const firstChange = { ...setting, value: 'fillStop' };
  db.exec(`CREATE TRIGGER fail_preference_notice BEFORE INSERT ON job_queue
    WHEN NEW.queue = 'neo_notes' AND json_extract(NEW.payload, '$.neoAttention.kind') = 'preference.changed'
    BEGIN SELECT RAISE(ABORT, 'synthetic preference notice failure'); END`);
  const failedPreferenceSave = await (async () => {
    try {
      const reply = await rpc('pack.preferences.set', firstChange);
      const read = await rpc<{ preference: unknown }>('pack.preferences.get', setting);
      return { reply, preference: read.preference };
    } finally {
      db.exec('DROP TRIGGER fail_preference_notice');
    }
  })();
  for (const value of ['fillStop', 'confirmed', 'confirmed'])
    assert.equal((await rpc('pack.preferences.set', { ...setting, value })).ok, true);
  const preference = await rpc<{
    preference: { value: string; setBy: string };
  }>('pack.preferences.get', setting);
  assert.equal(preference.preference.value, 'confirmed');
  assert.equal(preference.preference.setBy, 'human');
  const p4Only = mailbox().filter(({ payload }) =>
    /Retired question |The human changed a delegation pack setting/.test(JSON.stringify(payload)));
  assert.deepEqual(p4Only, [], 'retirement and preference changes must both wait for a round');
  const [notice] = held(created.question.id);
  assert.equal(held(created.question.id).length, 1);
  assert.equal((notice.payload.neoAttention as { level: number }).level, 4);

  const retry = await rpc('neo.question.ask', { askId: 'ask', kind: 'choice', options: ['Resume the work'], text: 'Is the prerequisite ready now?', retireWhen: check });
  assert(retry.ok && retry.question);
  db.exec("CREATE TRIGGER fail_notice BEFORE INSERT ON job_queue WHEN NEW.queue = 'neo_notes' AND json_extract(NEW.payload, '$.neoAttention.kind') = 'question.retired' BEGIN SELECT RAISE(ABORT, 'notice enqueue failed'); END");
  await service.sweepPacks();
  const failedEnqueue = await rpc('neo.question.get', { questionId: retry.question.id });
  assert.equal(failedEnqueue.question?.state, 'open');
  assert.equal(store.getTodo(waiting.id)?.blockedBy, 'waiting');
  assert.equal(held(retry.question.id).length, 0);
  db.exec('DROP TRIGGER fail_notice');
  await service.sweepPacks();
  const recoveredEnqueue = await rpc('neo.question.get', { questionId: retry.question.id });
  assert.equal(recoveredEnqueue.question?.state, 'retired');
  assert.equal(store.getTodo(waiting.id)?.blockedBy, null);
  assert.equal(held(retry.question.id).length, 1);

  const legacy = store.askQuestion('old-retirement', 'ask', {
    kind: 'reply', text: 'A question already retired before the upgrade', retireWhen: check,
    options: null, multiple: false, noLabel: null, yesLabel: null,
  }, Date.now());
  const legacyText = `Retired question ${legacy.id}: Retired before the upgrade.`;
  const legacyId = `neo-question-retired:${legacy.id}`;
  const to = { kind: 'session' as const, sessionId: owner };
  assert(store.retireQuestion(legacy, 'Retired before the upgrade.', null, Date.now()));
  assert.equal(enqueueMailboxEntry(jobs, createMailboxEntry({
    to, origin: renderAddress(to), messageUuid: legacyId,
    message: { type: 'user', parent_tool_use_id: null, inputKind: 'system', neoWakeEvent: true, message: { content: legacyText } },
  })).kind, 'enqueued');

  const beforeRound = mailbox();
  assert(!beforeRound.some(({ payload }) => payload.origin === 'neo.attention'));
  await service.attend({
    kind: 'request.reply_failed', subject: { type: 'request', id: 'synthetic-reply' },
    since: Date.now(), facts: { text: 'A synthetic reply needs attention' },
  });
  const [round, ...duplicates] = mailbox().filter(({ payload }) => payload.origin === 'neo.attention');
  assert(round);
  assert.equal(duplicates.length, 0);
  const roundId = round.payload.messageUuid;
  assert(typeof roundId === 'string');
  const input = round.payload.message as { message: { content: string } };
  const body = input.message.content;
  const [head, record] = body.split('## P4');
  assert.match(head, /A synthetic reply needs attention/);
  assert(record);
  for (const needle of [
    `Retired question ${created.question.id}: `,
    `Retired question ${retry.question.id}: `,
    'changed from unset (default) to "fillStop"',
    'changed from "fillStop" to "confirmed"',
  ]) assert.equal(record.split(needle).length - 1, 1, `P4 occurrences of ${needle}`);
  assert.notEqual(failedPreferenceSave.reply.ok, true);
  assert.equal(failedPreferenceSave.preference, null);
  await service.sweepPacks();
  assert.equal(held(created.question.id).length, 0);
  assert.equal(held(retry.question.id).length, 0);
  assert.equal(held(legacy.id).length, 0);
  assert.equal(mailbox().filter(({ payload }) => payload.origin === 'neo.attention' &&
    /Retired question |The human changed a delegation pack setting/.test(JSON.stringify(payload))).length, 1);
  assert(!body.includes(legacyText));

  app.jobProcessor.start();
  const deadline = performance.now() + 10_000;
  const delivered = [];
  for (const [uuid, text] of [[roundId, body], [legacyId, legacyText]]) {
    for (;;) {
      const status = app.db.getSDKMessageRepo().getUserSendStatus(owner, uuid);
      if (status) {
        const { messages } = await rpc<{ messages: { uuid: string; text: string }[] }>('session.messages.byStatus', {
          sessionId: owner, status,
        }, false);
        const message = messages.find((message) => message.uuid === uuid);
        assert.equal(message?.text, text);
        delivered.push({ uuid, text, status });
        break;
      }
      if (performance.now() >= deadline) {
        const job = jobs.getLatestByPayload('mailbox', { messageUuid: uuid });
        assert.fail(`Message ${uuid} did not reach the session reader (${job?.status}: ${JSON.stringify(job?.result ?? job?.error)})`);
      }
      await Bun.sleep(25);
    }
  }
  await app.jobProcessor.stop();
  receipts.push({ beforeCard, afterCard, failedEnqueue, recoveredEnqueue, delivered, isolatedPort: app.server.port });
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify({ passed: true, receipts, limits: 'Real isolated daemon, pack sweep and WebSocket operation receipts. No browser layout, provider, model or live database.' }, null, 2));
  console.log('PASS: the real operation door rejects unchecked unlinked cards; unmet facts keep the hold; passed facts atomically retire with evidence and hold a P4 note; failure rolls back and retry recovers; preferences and both retirements ride one urgent round.');
  }
} finally {
  ws?.close();
  await app?.cleanup();
  NeoService.prototype.recover = recover;
  globalThis.fetch = nativeFetch;
  writeFileSync(join(run, 'evidence/receipts.json'), JSON.stringify(receipts, null, 2));
}
