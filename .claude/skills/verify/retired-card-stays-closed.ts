process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { SDKMessage } from '@hyperneo/shared/sdk';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NEO_WORKER_BLOCKER, neoDaemonCardDraft } from '../../../packages/daemon/src/lib/neo/daemon-cards.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';
import { waitForSdkBodyCopy } from './wait-for-sdk-body-copy.ts';

const run = resolve(process.argv.at(-1)!);
const expectBug = process.argv.includes('--expect-bug');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
for (const name of ['workspace', 'evidence', 'bin']) mkdirSync(join(run, name), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'workspace') }),
    disableGoalProcessing: true,
  },
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
await app.spaceRuntimeService.ready();
await app.jobProcessor.stop();
await waitForSdkBodyCopy(app.db.getDatabase());
const service = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
const ws = new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`, {
  headers: { authorization: `Bearer ${await readLocalCredential()}` },
} as unknown as string[]);
await new Promise<void>((done, fail) => {
  ws.onopen = () => done();
  ws.onerror = () => fail(new Error('RPC unavailable'));
});
type Reply = Record<string, unknown>;
const rpc = (name: string, input: unknown) =>
  new Promise<Reply>((done, fail) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => fail(new Error(`${name} timed out`)), 15000);
    ws.onmessage = (event) => {
      const reply = JSON.parse(String(event.data));
      if (reply.id !== id && reply.requestId !== id) return;
      clearTimeout(timer);
      done(reply.error ? { error: reply.error } : (reply.data?.value ?? reply.data));
    };
    ws.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method: 'operation.invoke', data: { name, input }, timestamp: new Date().toISOString(), version: '1.0.0' }));
  });
const root = 'neo:00000000-0000-4000-8000-000000009890';
const seed = (id: string) =>
  app.db.createSession({ id, title: 'Synthetic retired card', workspacePath: join(run, 'workspace'), createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
const realNow = Date.now;
let shift = 0;
Date.now = () => realNow() + shift;
const minutes = (n: number) => { shift += n * 60_000; };
const cards = (askId: string) =>
  service.todos.listQuestions(askId).map((q) => ({ id: q.id.slice(0, 8), state: q.state, text: q.text.slice(0, 60) }));
const open = (askId: string) => service.todos.listQuestions(askId).filter((q) => q.state === 'open');
const report: { passed?: boolean; error?: string; cases: Reply[] } = { cases: [] };

async function blocked(kind: string) {
  const worker = `synthetic-${kind}`, id = `todo-${kind}`, at = Date.now();
  await seed(worker);
  const ask = service.todos.openMatter({ id: kind, sessionId: root, projectId: null, originMessageId: null, title: kind, request: 'Replay a retired card', createdAt: at });
  const todo = service.todos.addTodo(id, ask.id, { title: kind, doneWhen: 'Synthetic evidence exists', check: { pack: 'core', kind: 'evidence', params: { path: join(run, `missing-${kind}`) } }, instruction: 'Synthetic assigned work', named: null }, at);
  const ref = { adapter: 'hyperneo', id: worker };
  service.todoSessions.create(id, { verb: 'send', ref });
  service.todoSessions.recordRef(id, ref, at);
  service.todoSessions.recordSent(id, { inputBefore: at, opening: 'Synthetic assigned work', receipt: { executionId: worker, inputId: `${worker}-input` } });
  service.todos.updateTodo(todo, { state: 'doing', startedAt: at }, at);
  const dispatch = await service.todoSessions.inputs.accept(id, root, { verb: 'send', ref }, 'Synthetic assigned work', at);
  await service.todoSessions.inputs.recordOutcome(dispatch, { ref, receipt: { executionId: worker, inputId: `${worker}-input` } }, at);
  await app.db.saveUserMessage(worker, { type: 'user', uuid: `${worker}-input`, session_id: worker, parent_tool_use_id: null, message: { role: 'user', content: 'Synthetic assigned work' } } as SDKMessage, 'consumed');
  await new Promise((done) => setTimeout(done, 5));
  await app.db.saveSDKMessage(worker, { type: 'result', subtype: 'success', uuid: crypto.randomUUID(), parent_tool_use_id: null, is_error: false, result: 'Work paused.\nBlocked (needs_human): Awaiting synthetic approval', duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, permission_denials: [] } as SDKMessage);
  await rpc('work.status', { ref, since: at });
  await service.refreshDriverWork();
  if (expectBug) assert.equal(service.todos.getTodo(id)?.blockedBy, 'needs-human');
}
async function cardFor(kind: string) {
  const id = `todo-${kind}`;
  let source = 'daemon fallback';
  if (!open(kind).length) {
    source = 'Neo';
    const asked = await rpc('neo.question.ask', { askId: kind, todoId: id, kind: 'choice', text: 'Approve the synthetic step?', options: ['Approve'] });
    assert.equal(asked.ok, true, JSON.stringify(asked));
  }
  assert.equal(open(kind).length, 1);
  return { id, card: open(kind)[0]!, source };
}
async function sweeps(kind: string) {
  const seen = [];
  for (const step of [1, 2, 61, 61]) {
    minutes(step);
    await service.refreshDriverWork();
    seen.push({ afterMinutes: step, open: open(kind).length });
  }
  return seen;
}
const retire = (questionId: string) =>
  rpc('neo.question.retire', { questionId, reason: 'The linked work already finished.' });
const brief = (reply: Reply) => ({ ok: reply.ok, reason: typeof reply.reason === 'string' ? reply.reason.slice(0, 80) : undefined, error: reply.error });

try {
  await seed(root);
  new NeoRepository(app.db.getDatabase()).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });

  if (!expectBug) {
    const described = await rpc('operations.describe', { name: 'neo.question.retire' });
    assert.equal(described.found, true);
    const description = String(described.description);
    assert.doesNotMatch(description, /a card its todo is blocked on/i);
    assert.match(description, /no instruction and no check/);
    assert.match(description, /must be answered by the human/);
    report.cases.push({ case: 'Neo discovers the retire guidance', description });
  }

  for (const kind of ['retire', 'remove', 'continue', 'replace', 'finished']) await blocked(kind);
  minutes(61);
  await service.refreshDriverWork();
  const plain = await cardFor('retire');
  if (!expectBug) assert.equal(service.todos.getTodo(plain.id)?.blockedBy, 'waiting');
  const retired = await retire(plain.card.id);
  if (!expectBug) assert.equal(service.todos.getTodo(plain.id)?.state, 'doing');
  const swept = await sweeps('retire');
  report.cases.push({ case: 'Neo closes the card and releases the step', cardFrom: plain.source, retire: brief(retired), sweeps: swept, todo: service.todos.getTodo(plain.id)?.blockedBy, cards: cards('retire') });
  if (expectBug) {
    assert.equal(retired.ok, true);
    assert(swept.some((s) => s.open > 0), 'expected the old bug to reopen a card');
  } else {
    assert.equal(retired.ok, true, JSON.stringify(retired));
    assert.deepEqual(swept.map((s) => s.open), [0, 0, 0, 0]);
    assert.equal(service.todos.getQuestion(plain.card.id)?.state, 'retired');
    assert.equal(service.todos.listQuestions('retire').length, 1);

    for (const answered of [true, false]) {
      const kind = answered ? 'unrelated' : 'relay';
      await blocked(kind);
      const id = `todo-${kind}`;
      const question = { id: `turn-${kind}`, at: Date.now(), text: 'Which release should ship?', actions: ['First', 'Second'] };
      await service.todoSessions.write('stageTurnQuestion', id, question, Date.now());
      const relayed = await service.relayWorkerQuestion({ todoId: id, title: question.text, options: question.actions }, root);
      assert(relayed.ok && 'question' in relayed, JSON.stringify(relayed));
      if (answered) {
        service.todos.answerQuestion(relayed.question, ['First'], 'button', Date.now());
        const [route] = service.todos.questionAnswers.pending(relayed.question.id);
        assert(route);
        assert(service.todos.questionAnswers.accept(route.id, 'synthetic-receipt', Date.now()));
      }
      const own = answered ? await cardFor(kind) : null;
      const refreshed = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
      try {
        await refreshed.refreshDriverWork();
      } finally {
        await refreshed.dispose();
      }
      const cardId = own?.card.id ?? relayed.question.id;
      const receipt = await rpc('neo.question.get', { questionId: cardId });
      assert.equal((receipt.question as { state: string }).state, answered ? 'open' : 'retired', JSON.stringify(receipt));
      assert.equal(service.todos.getTodo(id)?.state, answered ? 'blocked' : 'doing');
      report.cases.push({ case: answered ? 'A later unrelated card stays open' : 'The worker’s obsolete relay retires', receipt });
    }

    await blocked('refusal');
    const refusalTodo = service.todos.getTodo('todo-refusal')!;
    const refusalCard = service.todos.askQuestion('refusal-card', 'refusal', neoDaemonCardDraft(NEO_WORKER_BLOCKER, [refusalTodo]), Date.now());
    const registry = app.sessionManager.getOperationRegistry();
    const refusal = 'stop_failed: synthetic worker did not stop';
    const refusingRegistry = createOperationRegistry(registry.entries.map((entry) => entry.name === 'neo.todo.remove'
      ? { ...entry, execute: async () => ({ ok: false, reason: refusal }) }
      : entry));
    app.sessionManager.setOperationRegistryProvider(() => refusingRegistry);
    try {
      const accepted = await rpc('neo.question.answer', { questionId: refusalCard.id, answer: ['Remove'] });
      assert.equal(accepted.ok, true, JSON.stringify(accepted));
      assert.equal(service.todos.getTodo(refusalTodo.id)?.state, 'doing');
      await service.deliverQuestionAnswers(refusalCard.id);
      const notices = app.db.getJobQueueRepo().listActiveByPayload('mailbox', { 'to.sessionId': root });
      const refused = notices.filter(({ payload }) => JSON.stringify(payload).includes(refusal));
      assert.equal(refused.length, 1, 'Neo receives one refusal after the card wait ends');
      report.cases.push({ case: 'A refused worker-card action tells Neo', reply: brief(accepted), notice: refused[0].payload });
    } finally {
      app.sessionManager.setOperationRegistryProvider(() => registry);
    }

    const cancelled = await cardFor('remove');
    const removed = await rpc('neo.todo.remove', { todoId: cancelled.id, reason: 'The linked work already finished.' });
    const afterRemove = open('remove').length;
    const closed = afterRemove ? await retire(cancelled.card.id) : null;
    const settled = await sweeps('remove');
    report.cases.push({ case: 'Neo removes the todo, then closes the card', remove: brief(removed), openAfterRemove: afterRemove, retire: closed && brief(closed), sweeps: settled, todo: service.todos.getTodo(cancelled.id)?.state ?? 'gone', cards: cards('remove') });
    assert.equal(removed.ok, true, JSON.stringify(removed));
    assert.deepEqual(settled.map((s) => s.open), [0, 0, 0, 0]);

    const going = await cardFor('continue');
    const continued = await rpc('neo.todo.continue', { todoId: going.id, message: 'Carry on without approval.' });
    const rightAfter = { state: service.todos.getTodo(going.id)?.state, blockedBy: service.todos.getTodo(going.id)?.blockedBy };
    const afterContinue = open('continue').length;
    const closedToo = await retire(going.card.id);
    const kept = await sweeps('continue');
    report.cases.push({ case: 'An unadmitted continue keeps the card until Neo retires it', continue: brief(continued), rightAfter, openAfterContinue: afterContinue, retire: brief(closedToo), sweeps: kept, todo: { state: service.todos.getTodo(going.id)?.state, blockedBy: service.todos.getTodo(going.id)?.blockedBy }, cards: cards('continue') });
    assert.equal(continued.ok, true, JSON.stringify(continued));
    assert.equal(afterContinue, 1);
    assert.deepEqual(rightAfter, { state: 'blocked', blockedBy: 'waiting' });
    assert.equal(closedToo.ok, true, JSON.stringify(closedToo));
    assert.deepEqual(kept.map((s) => s.open), [0, 0, 0, 0]);

    const swapped = await cardFor('replace');
    const asked = await rpc('neo.question.ask', { askId: 'replace', todoId: swapped.id, kind: 'choice', text: 'Better worded question?', options: ['Approve'], replaces: swapped.card.id });
    const one = await sweeps('replace');
    report.cases.push({ case: 'Neo replaces the card', ask: brief(asked), sweeps: one, cards: cards('replace') });
    assert.equal(asked.ok, true, JSON.stringify(asked));
    assert.deepEqual(one.map((s) => s.open), [1, 1, 1, 1]);

    const done = await cardFor('finished');
    writeFileSync(join(run, 'missing-finished'), 'Synthetic evidence.');
    await service.sweepPacks();
    const finished = await sweeps('finished');
    report.cases.push({ case: 'The work finished: the check passes on the next sweep', sweeps: finished, todo: { state: service.todos.getTodo(done.id)?.state, blockedBy: service.todos.getTodo(done.id)?.blockedBy }, cards: cards('finished') });
    assert.deepEqual(finished.map((s) => s.open), [0, 0, 0, 0]);
  }
  report.passed = true;
} catch (error) {
  report.error = String(error);
  throw error;
} finally {
  Date.now = realNow;
  ws.close();
  await service.dispose();
  await app.cleanup();
  writeFileSync(join(run, 'evidence/retired-card.json'), JSON.stringify(report, null, 2));
}
