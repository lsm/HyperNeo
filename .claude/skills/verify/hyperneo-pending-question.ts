import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { createNeoService } from '../../../packages/daemon/tests/unit/helpers/neo-service.ts';

process.env.HYPERNEO_SPACE = 'on';
const run = resolve(process.argv[2]);
const workspace = join(run, 'workspace');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(workspace, { recursive: true });
mkdirSync(join(run, 'evidence'), { recursive: true });

const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: workspace }),
    disableGoalProcessing: true,
  },
  verbose: false,
});
const service = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
const root = 'neo:00000000-0000-4000-8000-000000000001';
const worker = '00000000-0000-4000-8000-000000000002';
const ref = { adapter: 'hyperneo', id: worker };
const askId = 'native-question-ask';
const todoId = 'native-question-todo';
const labels = ['Preview', 'Staging'];
const retryTimes = ['Today', 'Tomorrow'];
const wakes = () => app.jobQueue.listJobs({ queue: 'mailbox' })
  .map(({ payload }) => JSON.stringify(payload))
  .filter((payload) => payload.includes('paused on a native prompt'));
const evidence: Record<string, unknown> = {};

async function rpc(method: string, input: unknown) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'rpc.ts'), method, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: String(app.server.port) },
    stdout: 'pipe',
    stderr: 'inherit',
  });
  const output = await new Response(child.stdout).text();
  assert.equal(await child.exited, 0);
  const result = JSON.parse(output);
  assert(!result.reply.error, output);
  return result.reply.value ?? result.reply;
}

async function waitForState(expectedId: string | null) {
  const deadline = performance.now() + 5000;
  while (true) {
    const state = JSON.parse(app.db.getSession(worker)?.processingState ?? '{}');
    if ((state.pendingQuestion?.toolUseId ?? null) === expectedId) return state;
    assert(performance.now() < deadline, `Native state did not settle for ${expectedId}`);
    await Bun.sleep(10);
  }
}

try {
  await app.spaceRuntimeService?.ready();
  await app.jobProcessor.stop();
  for (const id of [root, worker]) {
    await app.db.createSession({
      id,
      title: id === worker ? 'Synthetic worker' : 'Synthetic Neo',
      workspacePath: workspace,
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
      status: 'active',
      config: { queryMode: 'manual' },
      metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
    });
  }
  new NeoRepository(app.db.getDatabase()).reserveBinding({ sessionId: root, projectId: null, kind: 'neo' });
  const anchor = Date.now() - 1000;
  service.todos.openMatter({ id: askId, sessionId: root, projectId: null, originMessageId: null, title: 'Choose destination', request: 'Pick a destination', createdAt: anchor });
  const todo = service.todos.addTodo(todoId, askId, { title: 'Choose destination', doneWhen: 'Destination selected', instruction: 'Ask for a destination.', check: null, named: null }, anchor);
  service.todoSessions.create(todoId, { verb: 'send', ref });
  service.todoSessions.recordRef(todoId, ref, anchor);
  service.todos.updateTodo(todo, { state: 'doing', startedAt: anchor }, anchor);

  const session = await app.sessionManager.getSessionAsync(worker, {}, false);
  assert(session);
  const hook = session.askUserQuestionHandler.createPreToolUseHook();
  const question = (text: string, choices: string[]) => ({
    question: text,
    header: 'Destination',
    multiSelect: false,
    options: choices.map((label) => ({ label, description: label })),
  });
  const openNative = (id: string, questions: ReturnType<typeof question>[]) =>
    hook({
      session_id: worker,
      transcript_path: join(workspace, 'transcript.jsonl'),
      cwd: workspace,
      hook_event_name: 'PreToolUse',
      tool_name: 'AskUserQuestion',
      tool_use_id: id,
      tool_input: { questions },
    }, id, { signal: new AbortController().signal });

  async function relay(
    id: string,
    title: string,
    expected: { text: string; actions: string[]; labels: string[] },
    wakeCount: number
  ) {
    const native = await waitForState(id);
    const status = await rpc('work.status', { ref });
    evidence[id] = { nativeStatus: native.status, status: status.status, turnQuestion: status.turnQuestion ?? null };
    assert.equal(status.status, 'needs_you');
    assert.deepEqual(status.turnQuestion, {
      id, at: native.pendingQuestion.askedAt, text: expected.text, actions: expected.actions, answerInApp: true,
    });
    await service.refreshDriverWork();
    const queued = wakes();
    assert.equal(queued.length, wakeCount, JSON.stringify(queued));
    assert(queued.some((wake) => wake.includes(title)), JSON.stringify(queued));
    const outcome = await invokeOperation(app.sessionManager.getOperationRegistry(), 'neo.question.ask',
      { kind: 'relay', todoId, text: title, options: expected.actions },
      { source: 'mcp', role: 'neo', sessionId: root });
    assert.equal(outcome.kind, 'completed', JSON.stringify(outcome));
    const card = (outcome.value as { question?: { id: string } }).question;
    assert(card, JSON.stringify(outcome));
    const read = await rpc('neo.question.get', { questionId: card.id });
    assert.equal(read.question.state, 'open');
    assert.equal(read.question.sourceSession.id, worker);
    for (const label of expected.labels) assert(read.question.document.includes(label));
    assert.deepEqual(read.answerDelivery, []);
    const snap = await rpc('neo.snapshot', {});
    const step = snap.todoAsks.find((entry: { ask: { id: string } }) => entry.ask.id === askId)?.todos[0];
    assert.equal(step?.blockedBy, 'waiting');
    evidence[`${id}-card`] = { state: read.question.state, linked: true, blockedBy: step.blockedBy, wakes: queued.length };
    return card.id;
  }

  async function assertRetired(questionId: string) {
    await service.refreshDriverWork();
    const card = await rpc('neo.question.get', { questionId });
    assert.equal(card.question.state, 'retired');
    assert.deepEqual(card.answerDelivery ?? [], []);
    const snap = await rpc('neo.snapshot', {});
    const step = snap.todoAsks.find((entry: { ask: { id: string } }) => entry.ask.id === askId)?.todos[0];
    assert.equal(step?.state, 'doing');
    return card.question.state;
  }

  const firstTitle = 'Where should this run?';
  const first = openNative('native-first', [question(firstTitle, labels)]);
  const firstCard = await relay('native-first', firstTitle, {
    text: firstTitle, actions: labels, labels,
  }, 1);
  const retryTitle = 'Where should the retry run?';
  const second = openNative('native-second', [
    question(retryTitle, labels),
    question('When should it run?', retryTimes),
  ]);
  await waitForState('native-second');
  assert.equal((await first).hookSpecificOutput?.permissionDecision, 'deny');
  evidence.replaced = await assertRetired(firstCard);

  const secondCard = await relay('native-second', retryTitle, {
    text: `${retryTitle}\n- Preview\n- Staging\n\nWhen should it run?\n- Today\n- Tomorrow`,
    actions: [],
    labels: [...labels, ...retryTimes],
  }, 2);
  const answer = await rpc('rpc:question.respond', {
    sessionId: worker,
    toolUseId: 'native-second',
    responses: [
      { questionIndex: 0, selectedLabels: [labels[0]] },
      { questionIndex: 1, selectedLabels: [retryTimes[0]] },
    ],
  });
  assert.equal(answer.success, true);
  assert.equal((await second).hookSpecificOutput?.permissionDecision, 'allow');
  await waitForState(null);
  assert.equal((await rpc('work.status', { ref })).turnQuestion, undefined);
  evidence.answered = await assertRetired(secondCard);
  console.log('PASS: two native prompts opened linked waiting cards; replacement and native answer retired both.');
} finally {
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
  await service.dispose();
  await app.cleanup();
}
