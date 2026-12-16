import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { Result, WorkRef, WorkStarted } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { createOperationMcpServer } from '../../../packages/daemon/src/lib/operations/mcp-server.ts';
import { createNeoService } from '../../../packages/daemon/src/lib/neo/packs/runtime.ts';
import { CodingTodoPrRepository, createCodingTodoPack } from '../../../packages/daemon/src/lib/neo/packs/coding/todo-prs.ts';
import { CodingPrLedgerRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/pr-ledger.ts';
import { neoPlanRefusal, neoPlanSubject } from '../../../packages/daemon/src/lib/neo/todo-follow-up.ts';
import { Client } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../../packages/daemon/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { CodingStageFactsRepository } from '../../../packages/daemon/src/lib/neo/packs/coding/stage-facts.ts';
import type { NeoQuestion } from '../../../packages/shared/src/types/neo-ask.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { WorkDeliveryInputRepository } from '../../../packages/daemon/src/storage/repositories/work-delivery-input-repository.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createMockApiServer } from '../../../packages/daemon/tests/helpers/mock-api-server.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const folder = join(run, 'project');
mkdirSync(join(run, 'evidence'), { recursive: true });
mkdirSync(folder);
copyFileSync(new URL('./gh-stub.sh', import.meta.url), join(run, 'bin/gh'));
for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'])
  assert(!process.env[key]);
const mock = await createMockApiServer({ port: 0 });
await mock.start();
process.env.HYPERNEO_USE_DEV_PROXY = '1';
process.env.VERIFY_MOCK_PORT = String(mock.port);
const app = await createDaemonApp({
  config: {
    ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: folder }),
    disableWorktrees: true,
  },
  verbose: false,
});
assert.notEqual(app.server.port, 8399);
const port = app.server.port;
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({ createSocket: createLocalSocket, url: `ws://127.0.0.1:${app.server.port}/ws` });
hub.registerTransport(transport);
const observed: Record<string, unknown> = {};
let neo: ReturnType<typeof createNeoService> | undefined;
let desktop: ReturnType<typeof createOperationMcpServer> | undefined;
let client: Client | undefined;
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  await transport.connect();
  await hub.request('providers.create', {
    params: { providerId: 'anthropic', displayName: 'Local mock', kind: 'built_in', authType: 'api_key', isEnabled: true, isDefault: true, sortOrder: 0 },
    credentials: { apiKey: 'sk-devproxy-test-key' },
  });
  await hub.request('models.list', { forceRefresh: true });
  assert.notEqual(app.server.port, 8399);
  const db = app.db.getDatabase();
  const store = new NeoAskTodoRepository(db);
  const registry = app.sessionManager.getOperationRegistry();
  const owner = 'neo:00000000-0000-4000-8000-000000000537';
  const caller = { source: 'internal' as const, role: 'neo' as const, sessionId: owner };
  const timestamp = new Date().toISOString();
  db.prepare('INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(owner, 'Synthetic Neo', 'general', folder, timestamp, timestamp, 'active', '{}', '{}');
  new NeoRepository(db).reserveBinding({ sessionId: owner, kind: 'neo', projectId: null });
  store.openMatter({ id: 'ask', projectId: null, sessionId: owner, originMessageId: null, title: 'Synthetic plan', request: 'Synthetic request', createdAt: 1 });
  store.addTodo('plan', 'ask', { title: 'Plan', doneWhen: 'Cover the requirements', check: null, instruction: 'Document cache expiry', named: null }, 1);
  const startInput = {
    adapter: 'hyperneo',
    place: { machine: hostname(), folder, name: 'Synthetic' },
    title: 'Check the plan',
    message: 'Additional notes',
    todoId: 'plan',
    role: 'check',
    provider: 'anthropic',
    model: 'claude-haiku-5-5',
    effort: 'high',
  };
  const unmarked = await invokeOperation(registry, 'work.start', startInput, {
    ...caller,
    planCheckAttempt: 'unmarked-plan-attempt',
  });
  observed.unmarked = unmarked;
  assert(unmarked.kind === 'completed' && (unmarked.value as { reason?: string }).reason === 'todo_required', JSON.stringify(unmarked));
  db.prepare("UPDATE neo_todos SET plan=1, approved_at=1, evidence='Synthetic design' WHERE id='plan'").run();
  const empty = await invokeOperation(registry, 'work.start', startInput, caller);
  observed.empty = empty;
  assert(empty.kind === 'completed' && (empty.value as { ok: boolean }).ok === false, JSON.stringify(empty));
  store.addTodo('step', 'ask', { title: 'Add expiry', doneWhen: 'Built', check: null, instruction: 'Preserve cache keys', named: null, dependsOn: ['plan'] }, 1);
  const design = 'https://github.com/example/designs/pull/7';
  const revision = 'a'.repeat(40);
  const stage = new CodingStageFactsRepository(db);
  stage.observeHead(design, revision, 1);
  if (process.argv.includes('daemon-check')) {
    const implementationPr = 'https://github.com/example/designs/pull/9';
    const issueCheck = { pack: 'coding', kind: 'issue_closed', params: { issue: 'example/designs#10' } };
    const verify = store.addTodo('verify', 'ask', {
      title: 'Verify expiry', doneWhen: 'example/designs#10 completed', check: issueCheck,
      instruction: `Check expired keys and merge ${implementationPr}`, named: null, dependsOn: ['step'],
    }, 2);
    db.prepare("UPDATE neo_todos SET position = CASE id WHEN 'verify' THEN 1 ELSE 2 END WHERE id IN ('step', 'verify')").run();
    const stepIds = ['verify', 'step'];
    const designCheck = { pack: 'coding', kind: 'pr_merged', params: { urls: [design] } };
    db.prepare("UPDATE neo_todos SET check_json = ? WHERE id = 'plan'")
      .run(JSON.stringify(designCheck));
    const pack = createCodingTodoPack(new CodingTodoPrRepository(db), async () => []);
    const premature = pack.judge(verify, {
      observedAt: 3,
      prs: [{ url: implementationPr, state: 'OPEN', checks: 'pending', review: 'none' }],
      issue: {
        url: 'https://github.com/example/designs/issues/10', kind: 'issue', state: 'CLOSED',
        at: 2, done: true, closedBy: null, stateReason: 'COMPLETED',
      },
    });
    assert.equal(premature.state, 'done', 'the issue check can pass with its implementation PR open');
    const ledger = new CodingPrLedgerRepository(db);
    const at = Date.now();
    const [receipt] = await ledger.write('daemonMerge', { kind: 'begin', url: design, head: revision, actor: 'daemon:fixture', at });
    assert(receipt);
    await ledger.write('daemonMerge', { ...receipt, kind: 'finish', commit: 'c'.repeat(40), at });
    neo = createNeoService(app.db, app.sessionManager, app.messageHub, app.internalEventBus);
    const subject = neoPlanSubject(store.getTodo('plan')!, store.planFacts(store.getTodo('plan')!).steps, revision);
    const id = crypto.randomUUID();
    db.prepare("UPDATE neo_todos SET plan_check_json = ? WHERE id = 'plan'").run(JSON.stringify({
      attempt: { id, n: 1, key: subject, startedAt: at, outcome: null, notes: null, at: null },
    }));
    observed.startResult = await invokeOperation(registry, 'work.start', {
      ...startInput, message: `Read the design head ${revision}.`,
    }, { ...caller, planCheckAttempt: id });
    const deliveries = new WorkDeliveryInputRepository(db).list('plan');
    const delivery = deliveries.find(({ target }) => target.verb === 'start' && target.planStepIds);
    assert(delivery?.outcome && 'ref' in delivery.outcome, JSON.stringify({ deliveries, start: observed.startResult }));
    const attempt = store.getTodo('plan')?.planCheck;
    assert(attempt && 'attempt' in attempt && attempt.attempt.outcome === null);
    assert(delivery.message.includes(attempt.attempt.id));
    assert.deepEqual(delivery.target.planStepIds, stepIds);
    assert(delivery.message.includes('Preserve cache keys'));
    assert(delivery.message.includes('Check expired keys'));
    assert(delivery.message.includes(revision));
    const planJson = delivery.message.split('\n\n').find((section) => section.startsWith('{\n'));
    assert(planJson, 'the checker receives the recorded plan');
    const brief = JSON.parse(planJson);
    assert.equal(brief.scope, subject?.scope, 'the checker receives the recorded scope');
    assert.equal(brief.id, 'plan');
    assert.deepEqual(brief.check, designCheck);
    assert.deepEqual(brief.steps.map(({ id, dependsOn }: { id: string; dependsOn: string[] }) => ({ id, dependsOn })), [
      { id: 'verify', dependsOn: ['step'] },
      { id: 'step', dependsOn: ['plan'] },
    ]);
    assert(delivery.message.includes('Verify expiry (verify): coding.issue_closed'));
    observed.designPrerequisites = { scope: brief.scope, check: brief.check, steps: brief.steps, premature };
    const worker = delivery.outcome.ref.id;
    assert(db.prepare("SELECT 1 FROM neo_todo_roles WHERE todo_id = 'plan' AND role = 'check' AND id = ?").get(worker));
    const cli = Bun.spawn([
      process.execPath, 'packages/cli/main.ts', 'send', owner, '--from', worker,
      '--check', 'pass', '--steps', stepIds.join(','), '--attempt', attempt.attempt.id, 'Plan covers cache expiry.',
    ], { stdout: 'pipe', stderr: 'pipe' });
    const [exit, stdout, stderr] = await Promise.all([
      cli.exited, new Response(cli.stdout).text(), new Response(cli.stderr).text(),
    ]);
    assert.equal(exit, 0, stderr || stdout);
    assert.deepEqual(JSON.parse(stdout), { kind: 'recorded', todoId: 'plan' });
    assert.equal(neoPlanRefusal(store.planFacts(store.getTodo('plan')!), 'check'), null);
    observed.daemonChecker = { cliExit: exit, starts: deliveries.length, brief: delivery.message, receipt: JSON.parse(stdout) };
    const missingAttempt = await invokeOperation(registry, 'message.send', {
      to: owner, text: 'Checked without the attempt ID.', check: { verdict: 'pass', stepIds },
    }, { source: 'internal', role: 'direct_task_worker', sessionId: worker });
    assert(missingAttempt.kind === 'completed', JSON.stringify(missingAttempt));
    const edit = await invokeOperation(registry, 'neo.todo.edit', {
      todoId: 'verify', instruction: 'Check expired and fresh keys',
    }, caller);
    assert(edit.kind === 'completed' && (edit.value as { ok?: boolean }).ok, JSON.stringify(edit));
    const manual = await invokeOperation(registry, 'work.start', startInput, caller);
    assert(manual.kind === 'completed', JSON.stringify(manual));
    assert.deepEqual(manual.value, {
      ok: false, reason: 'todo_required', detail: 'The daemon owns the current plan check.', notSent: true,
    });
    const signoff = await invokeOperation(registry, 'neo.question.ask', {
      askId: 'ask', kind: 'choice', todoId: 'plan', todos: stepIds, signoff: true,
      text: 'Approve the cache expiry step?', options: ['Approve'],
    }, caller);
    assert(signoff.kind === 'completed', JSON.stringify(signoff));
    const gap = signoff.value as { ok: boolean; reason?: string };
    assert.equal(gap.ok, false);
    assert.equal(gap.reason, 'plan_signoff_is_daemon_owned');
    assert.equal(new WorkDeliveryInputRepository(db).list('plan').length, 1);
    const snapshot = await hub.request<{ humanQueue: { items: { todoId?: string; owner: string }[] } }>(
      'operation.invoke', { name: 'neo.snapshot', input: {} }
    );
    const ownerAfterEdit = snapshot.humanQueue.items.find(({ todoId }) => todoId === 'plan')?.owner;
    assert.deepEqual({ receipt: missingAttempt.value, ownerAfterEdit }, {
      receipt: { kind: 'rejected', reason: 'plan_check_attempt_closed' }, ownerAfterEdit: 'daemon',
    });
    observed.manualAfterEdit = { refusal: manual.value, gap: gap.reason, receipt: missingAttempt.value, ownerAfterEdit };
    console.log(`PASS: ${deliveries.length} checker start, ${stepIds.length} linked steps, accepted CLI verdict (exit ${exit}), and refused stale manual start`);
  } else {
  const companion = 'https://github.com/example/designs/pull/8';
  const companionHead = 'c'.repeat(40);
  stage.observeHead(companion, companionHead, 1);
  db.prepare("UPDATE neo_todos SET check_json = ? WHERE id = 'plan'")
    .run(JSON.stringify({ pack: 'coding', kind: 'pr_merged', params: { urls: [design, companion] } }));
  const start = await invokeOperation(registry, 'work.start', startInput, caller);
  observed.start = start;
  assert(start.kind === 'completed', JSON.stringify(start));
  const result = start.value as Result<WorkStarted>;
  assert(result.ok, JSON.stringify(result));
  const deliveries = new WorkDeliveryInputRepository(db).list('plan');
  const delivery = deliveries.find((item) => item.target.verb === 'start' && item.target.planStepIds);
  assert(delivery?.target.verb === 'start');
  assert.deepEqual(delivery.target.planStepIds, ['step']);
  for (const item of [
    'Document cache expiry', 'Cover the requirements', 'Synthetic design', 'Preserve cache keys', 'Additional notes',
    'Fail if any step’s done condition can pass before that step’s work is done',
    '- Add expiry (step): no check; done when Built',
    'hyperneo send <neo> --check pass|fail --steps', 'use report with kind "done"',
  ])
    assert(delivery.message.includes(item), item);
  assert(delivery.outcome && 'ref' in delivery.outcome && delivery.outcome.model, JSON.stringify(delivery.outcome));
  observed.brief = delivery.message;
  const send = (from: string, stepIds: string[], verdict: 'pass' | 'fail' = 'pass') => invokeOperation(registry, 'message.send', {
    to: owner, text: `Synthetic ${verdict} check ${stepIds.join(',')}`, check: { verdict, stepIds },
  }, { source: 'internal', sessionId: from, role: 'direct_task_worker' });
  const noDoerReceipt = await send(result.value.ref.id, ['step']);
  observed.noDoerReport = noDoerReceipt;
  assert(noDoerReceipt.kind === 'completed' && (noDoerReceipt.value as { kind: string }).kind === 'accepted');
  const noDoer = store.getTodo('plan')?.planCheck;
  assert(noDoer && 'stepIds' in noDoer, JSON.stringify(observed.noDoerReport));
  assert.deepEqual(noDoer.stepIds, ['step']);
  db.prepare("UPDATE neo_todos SET plan_check_json=NULL WHERE id='plan'").run();
  const planCheckReason = () => neoPlanRefusal(
    store.planFacts(store.getTodo('plan')!),
    'check'
  );
  const deliveryStore = new WorkDeliveryInputRepository(db);
  const recordedChecker = async (ref: WorkRef, model?: string) => {
    const receipt = await deliveryStore.accept('plan', `session:${owner}`, { ...delivery.target, adapter: ref.adapter }, 'Synthetic external checker', 4);
    await deliveryStore.recordOutcome(receipt, { ref, model }, 5);
  };
  const codexChecker = { adapter: 'codex-desktop', id: 'synthetic-codex-checker' };
  await recordedChecker(codexChecker, 'synthetic-codex-model');
  const cliSend = async (steps: string) => {
    const cli = Bun.spawn([
      process.execPath, 'packages/cli/main.ts', 'send', owner, '--from', `${codexChecker.adapter}:${codexChecker.id}`,
      '--check', 'pass', '--steps', steps, 'Checked the plan from the CLI.',
    ], { stdout: 'pipe', stderr: 'pipe' });
    const [exit, stdout, stderr] = await Promise.all([
      cli.exited, new Response(cli.stdout).text(), new Response(cli.stderr).text(),
    ]);
    assert(stdout, stderr);
    return { exit, reply: JSON.parse(stdout) };
  };
  const cliAccepted = await cliSend('step');
  observed.cli = cliAccepted;
  assert.equal(cliAccepted.exit, 0);
  assert.equal(cliAccepted.reply.kind, 'accepted');
  assert.equal(planCheckReason(), null, 'the CLI report must satisfy the plan-check gate');
  db.prepare("UPDATE neo_todos SET plan_check_json=NULL WHERE id='plan'").run();

  desktop = createOperationMcpServer(registry, () => ({
    role: 'direct_task_worker', profile: 'desktop', sessionId: result.value.ref.id,
  }), undefined, 'desktop', () => ({ to: owner, todoId: 'plan' }));
  client = new Client({ name: 'plan-check-proof', version: '1' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await desktop.instance.connect(serverSide);
  await client.connect(clientSide);
  const desktopSend = (stepIds: string[]) => client!.callTool({
    name: 'report', arguments: { kind: 'done', text: 'Checked the plan from desktop.', check: { verdict: 'pass', stepIds } },
  });
  const desktopAccepted = await desktopSend(['step']);
  assert.deepEqual(desktopAccepted.content, [{ type: 'text', text: 'Report received.' }]);
  assert.equal(planCheckReason(), null, 'the desktop report must satisfy the plan-check gate');
  observed.desktop = desktopAccepted;
  db.prepare("UPDATE neo_todos SET plan_check_json=NULL WHERE id='plan'").run();

  const rejected: string[] = [];
  const mailboxCount = () => (db.prepare("SELECT COUNT(*) AS count FROM job_queue WHERE queue = 'mailbox'").get() as { count: number }).count;
  const refuses = async (reason: string, from = result.value.ref.id, stepIds = ['step']) => {
    const before = mailboxCount();
    const checkBefore = store.getTodo('plan')?.planCheck;
    const outcome = await send(from, stepIds);
    assert(outcome.kind === 'completed');
    assert.deepEqual(outcome.value, { kind: 'rejected', reason });
    assert.deepEqual(store.getTodo('plan')?.planCheck, checkBefore);
    assert.equal(mailboxCount(), before);
    rejected.push(reason);
  };
  await refuses('no_check_delivery', 'codex-desktop:unknown-checker');
  const planState = store.getTodo('plan')!.state;
  db.prepare("UPDATE neo_todos SET state='removed' WHERE id='plan'").run();
  await refuses('todo_gone');
  db.prepare("UPDATE neo_todos SET state=? WHERE id='plan'").run(planState);
  await recordedChecker({ adapter: 'codex-desktop', id: 'unknown-model' });
  await refuses('checker_model_unknown', 'codex-desktop:unknown-model');
  const setDoer = (id: string, model: string | null) => {
    db.prepare("DELETE FROM neo_todo_roles WHERE todo_id='plan' AND role='do'").run();
    db.prepare("INSERT INTO neo_todo_roles (todo_id,role,adapter,id,model,at) VALUES ('plan','do','hyperneo',?,?,6)").run(id, model);
  };
  setDoer('synthetic-author', null);
  await refuses('doer_model_unknown');
  setDoer(result.value.ref.id, delivery.outcome.model);
  await refuses('checker_is_doer');
  setDoer('synthetic-author', delivery.outcome.model);
  await refuses('same_model_as_doer');
  db.prepare("DELETE FROM neo_todo_roles WHERE todo_id='plan' AND role='do'").run();
  await refuses('steps_differ: expected step', result.value.ref.id, ['wrong']);
  const beforeRefusedTools = mailboxCount();
  const badCli = await cliSend('wrong');
  assert.equal(badCli.exit, 1);
  assert.deepEqual(badCli.reply, { kind: 'rejected', reason: 'steps_differ: expected step' });
  const badDesktop = await desktopSend(['wrong']);
  assert.equal(badDesktop.isError, true);
  assert.deepEqual(badDesktop.content, [{ type: 'text', text: 'steps_differ: expected step' }]);
  assert.equal(mailboxCount(), beforeRefusedTools);
  assert.match(planCheckReason() ?? '', /^plan_check_missing/);
  const extraStep = store.addTodo('extra', 'ask', { title: 'Extra step', doneWhen: 'Built', check: null, instruction: null, named: null, dependsOn: ['plan'] }, 6);
  await refuses('steps_changed');
  store.updateTodo(extraStep, { state: 'removed' }, 7);
  const beforeFail = mailboxCount();
  const fail = await send(result.value.ref.id, ['step'], 'fail');
  assert(fail.kind === 'completed' && (fail.value as { kind: string }).kind === 'accepted');
  assert.equal(mailboxCount(), beforeFail + 1);
  assert.match(planCheckReason() ?? '', /^plan_check_missing/);
  observed.refusals = rejected;
  observed.failDeliveredWithoutCheck = true;

  const author = await deliveryStore.accept('plan', `session:${owner}`, {
    verb: 'start', adapter: 'hyperneo',
    place: { machine: 'synthetic', name: 'Other daemon', daemon: 'synthetic-remote' },
  }, 'Synthetic author brief', 2);
  db.prepare("UPDATE work_delivery_inputs SET target = json_set(target, '$.role', 'do') WHERE id = ?").run(author);
  await deliveryStore.recordOutcome(author, {
    ref: { adapter: 'hyperneo', id: 'synthetic-author', daemon: 'synthetic-remote' },
    model: 'synthetic-author-model',
  }, 3);
  const report = await send(result.value.ref.id, ['step']);
  observed.report = report;
  const recorded = store.getTodo('plan')?.planCheck;
  assert(recorded && 'stepIds' in recorded, JSON.stringify(report));
  assert.deepEqual(recorded.stepIds, ['step']);
  assert.equal(recorded.session, result.value.ref.id);
  const operation = async (name: string, input: object, actor: Parameters<typeof invokeOperation>[3] = caller) => {
    const response = await invokeOperation(registry, name, input, actor);
    assert(response.kind === 'completed', JSON.stringify(response));
    return response.value as { ok: boolean; reason?: string; question?: NeoQuestion };
  };
  const signoff = () => operation('neo.question.ask', {
    askId: 'ask', kind: 'choice', todoId: 'plan', todos: ['step'], signoff: true,
    text: 'Approve the cache expiry step?', options: ['Approve'],
  });
  const card = await signoff();
  observed.card = card;
  assert(card.ok && card.question, JSON.stringify(card));
  const subject = store.getQuestion(card.question.id)?.subject;
  assert.equal(subject?.revision, JSON.stringify([revision, companionHead]));
  assert.equal(subject.scope, 'implementation');
  observed.subject = subject;
  const human = { source: 'rpc' as const, principal: 'local', sessionId: owner };
  const sign = (question: NeoQuestion) =>
    operation('neo.question.answer', { questionId: question.id, answer: 'Approve' }, human);
  const chatAnswer = await operation('neo.question.recordReply', {
    questionId: card.question.id, answer: 'Approve', messageId: '9a17d1b1-2977-4128-a838-1a794f89131a',
  }, { ...caller, source: 'mcp' });
  observed.chatAnswer = chatAnswer;
  assert.match(chatAnswer.reason ?? '', /^button_required/);
  const answered = await sign(card.question);
  observed.buttonAnswer = answered;
  assert(answered.ok && answered.question?.answeredBy === 'button', JSON.stringify(answered));
  const failedAfterPass = await send(result.value.ref.id, ['step'], 'fail');
  observed.failedAfterPass = failedAfterPass;
  assert(failedAfterPass.kind === 'completed' && (failedAfterPass.value as { kind: string }).kind === 'accepted');
  assert.equal((store.getTodo('plan')!.planCheck as { verdict: string }).verdict, 'fail');
  const retryCard = await signoff();
  observed.cardAfterFail = retryCard;
  assert.match(retryCard.reason ?? '', /^plan_check_missing/);
  await send(result.value.ref.id, ['step']);
  const oldHeadCard = await signoff();
  assert(oldHeadCard.ok && oldHeadCard.question);
  stage.observeHead(design, 'b'.repeat(40), 2);
  observed.cardAfterHeadMove = await signoff();
  assert.match((observed.cardAfterHeadMove as { reason: string }).reason, /^plan_check_missing/);
  await refuses('steps_changed');
  const staleAnswer = await sign(oldHeadCard.question);
  observed.staleAnswer = staleAnswer;
  assert.match(staleAnswer.reason ?? '', /^question_closed/);
  assert.equal(store.getQuestion(oldHeadCard.question.id)?.state, 'retired');
  stage.observeHead(design, revision, 3);
  const pending = await signoff();
  assert(pending.ok && pending.question);
  const edited = await operation('neo.todo.edit', { todoId: 'step', instruction: 'Preserve expiry and key semantics' });
  assert(edited.ok, JSON.stringify(edited));
  const staleStepCard = await signoff();
  observed.cardAfterStepEdit = staleStepCard;
  assert.match(staleStepCard.reason ?? '', /^plan_check_missing/);
  assert.equal(store.getQuestion(pending.question.id)?.state, 'retired');
  await refuses('steps_changed');
  console.log(`PASS: three checker report paths, ${rejected.length} refusal checks, fail supersedes pass, button-only sign-off, changed head and changed step invalidate sign-off`);
  }
} catch (error) {
  observed.error = String(error);
  throw error;
} finally {
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(observed, null, 2));
  await neo?.dispose();
  await client?.close();
  await desktop?.instance.close();
  transport.disconnect?.();
  await Promise.race([app.cleanup(), new Promise((done) => setTimeout(done, 10_000))]);
  await mock.stop();
  const reachable = await fetch(`http://127.0.0.1:${port}/health`).then(() => true, () => false);
  assert(!reachable, `test daemon still listening on ${port}`);
  console.log(`Daemon port ${port} closed`);
}
process.exit(process.exitCode ?? 0);
