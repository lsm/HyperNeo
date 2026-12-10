import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { Result, WorkDetail, WorkStarted } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { copilotCliVersion, copilotRuntimeClient } from '../../../packages/daemon/src/lib/drivers/copilot-runtime-client.ts';
import { buildSafeProcessEnv } from '../../../packages/daemon/src/lib/safe-process-env.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';

const args = process.argv.slice(2);
const run = args.pop()!;
const [mode, cli, model] = args;
const live = mode === '--attended';
assert(live ? args.length === 3 && cli.startsWith('/') && model : !args.length);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert(!existsSync(join(run, 'data')));
const workspace = join(run, 'workspace');
const peer = join(run, 'bin/copilot');
const fixture = new URL('../../../packages/daemon/tests/fixtures/copilot-sdk.ts', import.meta.url).pathname;
mkdirSync(workspace);
mkdirSync(join(run, 'evidence'));
writeFileSync(join(run, 'home/copilot-list.json'), '[]');
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
if (live) symlinkSync(cli, peer);
else writeFileSync(peer, `#!/usr/bin/env bun\nprocess.argv.push('--production-version'); await import(${JSON.stringify(fixture)});\n`, { mode: 0o700 });
process.env.COPILOT_CLI_PATH = peer;
process.chdir(run);
globalThis.fetch = (() => { throw new Error('External HTTP disabled'); }) as typeof fetch;
const app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') }), disableWorktrees: true }, verbose: false });
const hub = new MessageHub({ defaultSessionId: 'global' });
const transport = new WebSocketClientTransport({
  createSocket: createLocalSocket, url: `ws://127.0.0.1:${app.server.port}/ws`, autoReconnect: false,
});
hub.registerTransport(transport);
const observations: unknown[] = [];
let cliVersion: string | undefined;
let journal = '';
let wakes = 0;
let verified = false;
const rpc = async <T>(name: string, input: object) => {
  const response = await hub.request<T>('operation.invoke', { name, input });
  observations.push({ name, response });
  return response;
};
try {
  await transport.initialize();
  if (live) {
    const env = buildSafeProcessEnv();
    const version = await copilotCliVersion(peer, env, 5_000);
    const probe = copilotRuntimeClient(version, peer, env, join(run, 'version-check'), workspace);
    try {
      await probe.start();
      const { version, protocolVersion } = await probe.getStatus();
      cliVersion = version;
      console.log(`Copilot CLI ${version}, protocol ${protocolVersion}.`);
    } finally {
      await probe.forceStop();
    }
  }
  const started = await rpc<Result<WorkStarted>>('work.start', {
    adapter: 'copilot-cli', place: { machine: hostname(), folder: workspace, name: 'Synthetic project' },
    title: 'Pending CLI questions',
    ...(live
      ? { model, effort: 'medium', message: 'Reply with the single word pong. Do not use tools.' }
      : { model: 'synthetic-effort-model', effort: 'medium', message: 'hold' }),
  });
  assert(started.ok, JSON.stringify(started));
  const { ref, receipt } = started.value;
  const { sessionId } = await rpc<{ sessionId: string }>('neo.open', {});
  const asks = new NeoAskTodoRepository(app.db.getDatabase());
  const sessions = new NeoTodoSessionRepository(app.db.getDatabase());
  const at = Date.now() - 10;
  const askId = 'fixture-ask';
  asks.openMatter({ id: askId, sessionId, projectId: null, originMessageId: null,
    title: 'Rollout decisions', request: 'Prepare the rollout', createdAt: at });
  const todo = asks.addTodo('fixture-todo', askId, {
    title: 'Prepare the rollout', doneWhen: 'Ready', check: null, instruction: 'Prepare the rollout', named: null,
  }, at);
  sessions.create(todo.id, { verb: 'adopt', ref });
  sessions.recordRef(todo.id, ref, at);
  asks.updateTodo(todo, { state: 'doing', report: 'Started', startedAt: at }, at);
  const refresh = async () => {
    const { id } = app.jobQueue.enqueue({ queue: 'neo.work.driver.refresh', payload: { scope: 'neo' }, runAt: Date.now() });
    const deadline = Date.now() + 5000;
    while (app.jobQueue.getJob(id)?.status !== 'completed' && Date.now() < deadline) await Bun.sleep(30);
    assert.equal(app.jobQueue.getJob(id)?.status, 'completed');
  };
  const events = (...entries: { type: string; data: object }[]) =>
    writeFileSync(join(workspace, 'question-events.json'), JSON.stringify(entries));
  const promptWakes = () => app.jobQueue.listJobs({ queue: 'mailbox' })
    .filter(({ payload }) => JSON.stringify(payload).includes('paused on a native prompt'));
  const status = async (input = receipt) => {
    const result = await rpc<Result<WorkDetail>>('work.status', { ref, receipt: input });
    assert(result.ok, JSON.stringify(result));
    return result.value;
  };
  const relayPrompt = async (text: string, actions: string[]) => {
    await refresh();
    assert.equal(promptWakes().length, ++wakes);
    const staged = sessions.readNudge(todo.id)?.workerQuestion;
    assert.equal(staged?.title, text);
    assert.deepEqual(staged?.options, actions);
    const relay = await invokeOperation(app.sessionManager.getOperationRegistry(), 'neo.question.ask',
      { kind: 'relay', todoId: todo.id, text, options: actions }, { source: 'mcp', role: 'neo', sessionId });
    const card = asks.listQuestions(askId).find((entry) => entry.state === 'open');
    assert(card, JSON.stringify(relay));
    const publicCard = await rpc<{ question: { state: string }; answerDelivery: unknown[] }>('neo.question.get', { questionId: card.id });
    assert.equal(publicCard.question.state, 'open');
    assert.deepEqual(publicCard.answerDelivery, []);
    assert.deepEqual(card.options, ['I answered in the app']);
    return card;
  };
  if (live) {
    const until = async (input: typeof receipt, want: WorkDetail['status']) => {
      const deadline = Date.now() + 60_000;
      let result = await status(input);
      while (result.status !== want && ['queued', 'running'].includes(result.status) && Date.now() < deadline) {
        await Bun.sleep(500);
        result = await status(input);
      }
      assert.equal(result.status, want, JSON.stringify(result));
      return result;
    };
    assert.match((await until(receipt, 'done')).lastReply ?? '', /\bpong\b/i);
    const sent = await rpc<Result<{ receipt?: typeof receipt }>>('work.send', {
      ref, message: 'Call the ask_user tool now. Ask exactly "Which rollout target?" with the choices "Staging" and "Production". Wait for the tool result. Do not pick an answer yourself.',
    });
    assert(sent.ok && sent.value.receipt, JSON.stringify(sent));
    const pending = await until(sent.value.receipt, 'needs_you');
    assert.match(pending.turnQuestion?.id ?? '', /^user_input:/);
    assert.match(pending.turnQuestion?.text ?? '', /Which rollout target\?/i);
    assert.deepEqual(pending.turnQuestion?.actions, ['Staging', 'Production']);
    const card = await relayPrompt(pending.turnQuestion!.text, pending.turnQuestion!.actions);
    assert.deepEqual(await rpc('work.stop', { ref }), { ok: true, value: { stopped: true } });
    const stopped = await status(sent.value.receipt);
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.turnQuestion, undefined);
    await refresh();
    const retired = await rpc<{ question: { state: string } }>('neo.question.get', { questionId: card.id });
    assert.equal(retired.question.state, 'retired');
  } else {
    for (const { kind, text, actions, data } of [
      { kind: 'permission', text: 'Copilot approval requested: inspect the release plan', actions: ['Approve once', 'Deny'],
        data: { permissionRequest: { kind: 'read', path: '/fixture/plan' }, promptRequest: { intention: 'inspect the release plan' } } },
      { kind: 'user_input', text: 'Which target?', actions: ['Staging', 'Production'],
        data: { question: 'Which target?', choices: ['Staging', 'Production'], allowFreeform: false } },
      { kind: 'elicitation', text: 'Choose a rollout tier.', actions: ['Preview', 'General'],
        data: { message: 'Choose a rollout tier.', mode: 'form', requestedSchema: {
          type: 'object', properties: { tier: { type: 'string', enum: ['Preview', 'General'] } }, required: ['tier'],
        } } },
    ]) {
      const requestId = `fixture-${kind}`;
      events(
        { type: `${kind}.requested`, data: { requestId, ...data } },
        { type: `${kind}.completed`, data: { requestId: 'another-request' } },
        { type: 'session.idle', data: {} },
      );
      const pending = await status();
      assert.equal(pending.status, 'needs_you');
      assert.deepEqual(pending.turnQuestion && {
        id: pending.turnQuestion.id, text: pending.turnQuestion.text, actions: pending.turnQuestion.actions,
      }, { id: `${kind}:${requestId}`, text, actions });
      const card = await relayPrompt(text, actions);
      const accepted = await rpc<Result<unknown>>('work.send', { ref, message: 'queued' });
      assert(accepted.ok, JSON.stringify(accepted));
      events({ type: `${kind}.completed`, data: { requestId } });
      const recovered = await status();
      assert.equal(recovered.status, 'running');
      assert.equal(recovered.turnQuestion, undefined);
      await refresh();
      const retired = await rpc<{ question: { state: string } }>('neo.question.get', { questionId: card.id });
      assert.equal(retired.question.state, 'retired');
    }
    events(
      { type: 'user_input.requested', data: { requestId: 'first', toolCallId: 'finished-tool', question: 'First question' } },
      { type: 'elicitation.requested', data: { requestId: 'first', message: 'Second question' } },
      { type: 'user_input.completed', data: { requestId: 'missing' } },
      { type: 'elicitation.completed', data: { requestId: 'first', result: { action: 'cancel' } } },
    );
    assert.equal((await status()).turnQuestion?.id, 'user_input:first');
    events({ type: 'tool.execution_complete', data: { toolCallId: 'finished-tool', result: {} } });
    assert.equal((await status()).status, 'running');
    const longQuestion = 'Which deployment target should the release use? '.repeat(6).trim();
    events({ type: 'user_input.requested', data: { requestId: 'aborted', question: longQuestion } });
    const longStatus = await status();
    assert.equal(longStatus.waitingFor, longQuestion.slice(0, 200));
    assert.equal(longStatus.turnQuestion?.text, longQuestion);
    events({ type: 'session.idle', data: { aborted: true } });
    const aborted = await status();
    assert.equal(aborted.status, 'stopped');
    assert.equal(aborted.turnQuestion, undefined);
  }
  journal = readFileSync(join(run, 'data/copilot-workers', ref.id, 'session-state', ref.id, 'events.jsonl'), 'utf8');
  verified = true;
} finally {
  await transport.close();
  await app.cleanup();
  const trace = join(workspace, 'calls.jsonl');
  const calls = existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify({ cliVersion, rpcCount: observations.length, wakes, observations, calls }, null, 2));
  assert(calls.every((call) => !call.secretPresent));
  for (const pid of new Set<number>(calls.map((call) => call.pid)))
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
  if (verified) writeFileSync(join(run, 'evidence/events.jsonl'), journal);
  if (verified && !live) {
    assert.deepEqual(calls.filter((call) => call.method === 'session.eventLog.registerInterest').map((call) => call.params.eventType),
      ['user_input.requested', 'elicitation.requested']);
    assert.equal(calls.filter((call) => call.method === 'session.permissions.handlePendingPermissionRequest').length, 0);
  }
}
console.log(`Observed ${observations.length} RPC replies, ${wakes} Neo wake(s), and ${journal.trim().split('\n').length} ${live ? 'live CLI' : 'fixture'} journal events.`);
