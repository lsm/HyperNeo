import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { spawnProcess } from '../../../packages/daemon/src/lib/runtime-spawn/index.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import type { QueryRunner } from '../../../packages/daemon/src/lib/agent/query-runner.ts';
import type { ProcessingStateManager } from '../../../packages/daemon/src/lib/agent/processing-state-manager.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
const workerId = crypto.randomUUID();
const worker = { adapter: 'claude-desktop', id: `local_${workerId}` };
const records = join(run, 'home/Library/Application Support/Claude/claude-code-sessions/fixture/account');
const project = join(run, 'home/.claude/projects', run.replace(/[/.]/g, '-'));
const transcript = join(project, `${workerId}.jsonl`);
const workerPid = join(run, 'worker.pid');
const workerRelease = join(run, 'worker.release');
const releaseWorker = async () => {
  if (!existsSync(workerPid)) return;
  const pid = Number(readFileSync(workerPid, 'utf8'));
  writeFileSync(workerRelease, 'done');
  const deadline = Date.now() + 5_000;
  while (true) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH');
      rmSync(workerPid);
      return;
    }
    assert(Date.now() < deadline, 'synthetic worker did not exit');
    await new Promise((done) => setTimeout(done, 20));
  }
};
mkdirSync(records, { recursive: true });
mkdirSync(project, { recursive: true });
writeFileSync(join(records, `${worker.id}.json`), JSON.stringify({ sessionId: worker.id,
  cliSessionId: workerId, cwd: run, title: 'Synthetic worker', permissionMode: 'auto' }));
writeFileSync(join(run, 'bin/claude'), `#!/usr/bin/env bun
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'agents' && args[1] === '--json') {
  console.log('[]');
} else if (args[0] === '-p' && args[1] === '--resume' && args[2] === ${JSON.stringify(workerId)}) {
  let message = '';
  for await (const line of console) {
    message = JSON.parse(line).message.content;
    break;
  }
  appendFileSync(${JSON.stringify(transcript)}, JSON.stringify({
    type: 'user', uuid: crypto.randomUUID(), timestamp: new Date().toISOString(),
    message: { role: 'user', content: message },
  }) + '\\n');
  writeFileSync(${JSON.stringify(workerPid)}, String(process.pid));
  const deadline = Date.now() + 60_000;
  while (!existsSync(${JSON.stringify(workerRelease)}) && Date.now() < deadline)
    await Bun.sleep(20);
} else {
  process.exitCode = 2;
}
`, { mode: 0o700 });
const network = globalThis.fetch;
globalThis.fetch = ((input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  assert(['127.0.0.1', 'localhost'].includes(url.hostname), 'external requests disabled');
  return network(input, init);
}) as typeof fetch;
const cases: Record<string, unknown>[] = [];
let restarts = 0;
let passed = false;
const app = await createDaemonApp({ config: { ...getConfig({ port: 0, host: '127.0.0.1',
  dbPath: join(run, 'data/daemon.db'), workspaceRoot: run }), disableWorktrees: true }, verbose: false });
let socket: ReturnType<typeof createLocalSocket> | undefined;
try {
  await app.jobProcessor.stop();
  assert(![8399, 8499].includes(app.server.port));
  await app.spaceRuntimeService.ready();
  const repo = new NeoRepository(app.db.getDatabase());
  const id = repo.defaultBinding()?.sessionId ?? 'neo:10000000-0000-4000-8000-000000000001';
  if (!app.db.getSession(id)) await app.db.createSession({ id, title: 'Restart fixture', workspacePath: run,
    createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active',
    config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0,
      outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  repo.reserveBinding({ sessionId: id, kind: 'neo', projectId: null });
  const session = await app.sessionManager.getSession(id);
  const state = (session as unknown as { stateManager: ProcessingStateManager }).stateManager;
  await state.setIdle();
  socket = createLocalSocket(`ws://127.0.0.1:${app.server.port}/ws`, join(run, 'data/local-rpc.credential'));
  const speechIds: string[] = [];
  socket.on('message', (raw) => { const frame = JSON.parse(String(raw));
    if (frame.method === 'neo.speech' && frame.data?.type === 'say') speechIds.push(frame.data.id); });
  await new Promise<void>((done, fail) => { socket!.once('open', done); socket!.once('error', fail); });
  const rpc = <T>(method: string, data: unknown, timeout = 10_000) => new Promise<T>((done, fail) => {
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => { socket!.off('message', receive); fail(new Error(`${method} timeout`)); }, timeout);
    const receive = (raw: unknown) => { const frame = JSON.parse(String(raw));
      if ((frame.requestId ?? frame.id) !== requestId) return;
      clearTimeout(timer); socket!.off('message', receive);
      if (frame.error) fail(new Error(frame.error.message ?? JSON.stringify(frame.error))); else done(frame.data); };
    socket!.on('message', receive);
    socket!.send(JSON.stringify({ id: requestId, type: 'REQ', method, data, sessionId: 'global',
      timestamp: new Date().toISOString(), version: '1.0.0' }));
  });
  const operation = <T>(name: string, input: unknown, timeout?: number) => rpc<T>('operation.invoke', { name, input }, timeout);
  const sendWorker = (message: string, timeout?: number) =>
    operation<{ ok: boolean; value?: { delivered: boolean } }>('work.send', {
      ref: worker, from: `session:${id}`, message,
    }, timeout);
  const reserve = async () => {
    const child = spawnProcess([process.execPath, resolve('packages/cli/main.ts'), 'reserve-restart'], {
      stdout: 'pipe', stderr: 'pipe', env: { ...process.env, HYPERNEO_SESSION_DOOR: join(run, 'data/session-door.sock') },
    });
    const text = await new Response(child.stdout).text();
    const error = await new Response(child.stderr).text();
    const code = await child.exited;
    assert(text.trim(), error);
    return { code, value: JSON.parse(text) as { ok: boolean; reason?: string; pid?: number; expiresAt?: number } };
  };
  const refused = async (name: string, reason: string) => {
    const before = restarts;
    const result = await reserve();
    cases.push({ name, restarts, ...result });
    assert.equal(result.code, 1, name); assert.equal(result.value.reason, reason);
    assert.equal(restarts, before);
  };
  await rpc('settings.global.update', { updates: { voice: { enabled: true, mode: 'batch',
    endpoint: 'http://127.0.0.1:1/transcriptions', model: 'fixture', allowPrivateNetwork: true } } });
  const stream = await rpc<{ streamId: string }>('voice.stream.start', { encoding: 'pcm16', sampleRate: 16000 });
  await refused('open microphone', 'voice_busy');
  await rpc('voice.stream.cancel', stream);
  await operation('neo.speech.listen', { sessionId: id, enabled: true, audio: true });
  await refused('capture rotation gap with listener', 'voice_busy');
  await operation('neo.speech.listen', { sessionId: id, enabled: false });
  await operation('neo.speech.listen', { sessionId: id, enabled: true });
  const spoken = await invokeOperation(app.sessionManager.getOperationRegistry(), 'neo.speech.say',
    { requestId: 'fixture-speech', text: 'Synthetic speech fixture' }, { source: 'mcp', role: 'neo', sessionId: id });
  assert.equal(spoken.kind, 'completed');
  const speech = (spoken as { value: { id: string; ok: boolean } }).value;
  assert(speech.ok);
  await refused('queued speech', 'voice_busy');
  await operation('neo.speech.ack', { sessionId: id, id: speech.id, state: 'playing' });
  await refused('playing speech', 'voice_busy');
  await operation('neo.speech.ack', { sessionId: id, id: speech.id, state: 'played' });
  await state.setProcessing('fixture-turn');
  await refused('busy Neo turn', 'neo_busy');
  await state.setIdle();
  const delivery = await sendWorker('Hold this synthetic worker turn');
  assert(delivery.ok && delivery.value?.delivered, JSON.stringify(delivery));
  const pid = Number(readFileSync(workerPid, 'utf8'));
  process.kill(pid, 0);
  await refused('worker turn still running after dispatch receipt', 'worker_busy');
  await releaseWorker();
  const clock = Date.now;
  let expired: { streamId: string };
  try {
    Date.now = () => clock() - 3 * 60_000 - 1;
    expired = await rpc('voice.stream.start', { encoding: 'pcm16', sampleRate: 16000 });
    await rpc('voice.stream.chunk', { ...expired, audioBase64: 'AAA=' });
  } finally {
    Date.now = clock;
  }
  const clear = await reserve();
  assert.equal(clear.code, 0); assert(clear.value.ok);
  const expiresAt = clear.value.expiresAt!;
  assert.equal(clear.value.pid, process.pid); assert(expiresAt > Date.now());
  await assert.rejects(rpc('voice.testConnection', {}), /updating/i);
  cases.push({ name: 'settings probe refuses during the lease', restarts });
  await assert.rejects(rpc('voice.stream.chunk', { ...expired, audioBase64: 'AAA=' }), /Unknown voice stream/);
  await assert.rejects(rpc('voice.stream.stop', expired), /Unknown voice stream/);
  cases.push({ name: 'expired chunk and stop refuse during the lease', restarts });
  restarts++;
  cases.push({ name: 'all clear after worker exits, with text-only listener and old receipt', restarts, ...clear });
  await assert.rejects(rpc('voice.stream.start', {}), /updating/i);
  const listen = await operation<{ ok: boolean; reason: string; retryable: boolean }>('neo.speech.listen',
    { sessionId: id, enabled: true, audio: true });
  assert.deepEqual(listen, { ok: false, reason: 'updating', retryable: true });
  session.messageQueue.clear();
  rmSync(workerRelease);
  const sentAt = Date.now();
  assert(sentAt < expiresAt);
  const retainedWork = sendWorker('Deliver this worker input after the lease', 30_000);
  const inputId = crypto.randomUUID();
  await app.db.writeSDKMessage('saveUserMessage', id, { type: 'user', uuid: inputId,
    session_id: id, parent_tool_use_id: null, message: { role: 'user', content: 'Retained input' } }, 'enqueued');
  await state.setQueued(inputId);
  session.messageQueue.start();
  const admitted = session.messageQueue.enqueueWithId(inputId, 'Retained input', false, { durable: true });
  const runner = (session as unknown as { queryRunner: QueryRunner }).queryRunner;
  const feed = runner.createMessageGeneratorWrapper(0);
  const pending = feed.next();
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(state.getState().status, 'queued');
  assert(app.db.getMessageByStatusAndUuid(id, 'enqueued', inputId));
  const [yielded, retainedDelivery] = await Promise.all([pending, retainedWork]);
  assert(!yielded.done);
  assert(JSON.stringify(yielded.value.message.content).includes('Retained input'));
  assert(app.db.getMessageByStatusAndUuid(id, 'consumed', inputId));
  assert.equal(state.getState().status, 'processing');
  const end = feed.next();
  session.messageQueue.stop();
  await end;
  await admitted;
  cases.push({ name: 'reservation wins race, voice refuses and Neo input waits until expiry', restarts });
  assert(retainedDelivery.ok && retainedDelivery.value?.delivered, JSON.stringify(retainedDelivery));
  const workerInput = JSON.parse(readFileSync(transcript, 'utf8').trim().split('\n').at(-1)!);
  const startedAt = Date.parse(workerInput.timestamp);
  cases.push({ name: 'headless worker dispatch waits until lease expiry', sentAt, expiresAt, startedAt });
  assert(startedAt >= expiresAt, 'worker spawned during the restart lease');
  assert.equal(restarts, 1);
  await state.setIdle();
  const cutPid = Number(readFileSync(workerPid, 'utf8'));
  await refused('next update waits for the running worker turn', 'worker_busy');
  try {
    Date.now = () => clock() + 5 * 60_000 - 10_000;
    await refused('worker turn still holds the update just before five minutes', 'worker_busy');
    Date.now = () => clock() + 5 * 60_000;
    const bounded = await reserve();
    cases.push({ name: 'five minutes after the first refusal the update is granted', restarts, ...bounded });
    process.kill(cutPid, 0);
    assert.equal(bounded.code, 0); assert(bounded.value.ok);
    restarts++;
  } finally {
    Date.now = clock;
  }
  assert.equal(restarts, 2);
  passed = true;
} finally {
  try {
    await releaseWorker();
  } finally {
    socket?.close();
    await app.cleanup();
    writeFileSync(join(run, 'evidence/deploy-wait.json'), JSON.stringify({ passed, restarts,
      cases, resourcesClosed: true }, null, 2));
  }
}
console.log(`PASS ${cases.length} deploy reservation cases, fake restarts=${restarts}`);
