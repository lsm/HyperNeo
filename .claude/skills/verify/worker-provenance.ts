import { withTodoOperationWork } from '../../../packages/daemon/tests/unit/helpers/todo-work.ts';
import { seedHistoricalAsk } from './accepted-ask-fixtures.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { createNeoTodoRunner } from '../../../packages/daemon/src/lib/neo/todo-runner.ts';
import { readWorkspaceIdentity } from '../../../packages/daemon/src/lib/drivers/code-identity.ts';
import { gatewayFor } from '../../../packages/daemon/src/storage/db-gateway/db-gateway.ts';
import { strict as assert } from 'node:assert';
import { createServer } from 'node:net';
import { EventEmitter } from 'node:events';
import { chmodSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopHelperTitle } from '../../../packages/daemon/src/lib/drivers/claude-remote-control.ts';
import { CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF } from '../../../packages/prompts/src/mod.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { readLocalCredential } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import type { Result, WorkDelivery, WorkDetail, WorkStarted } from '../../../packages/daemon/src/lib/drivers/types.ts';

const portText = process.argv[2], runText = process.argv.at(-1)!;
const run = resolve(runText);
const port = Number(portText);
assert(Number.isInteger(port) && port >= 0 && port < 65536 && port !== 8399);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
assert(!existsSync(join(run, 'data')));
for (const dir of ['bin', 'evidence', 'workspace', 'home/.claude']) mkdirSync(join(run, dir), { recursive: true });
const fixture = fileURLToPath(new URL('../../../packages/daemon/tests/fixtures/claude-b1-cli.ts', import.meta.url));
const wrapper = (name: string, setup = '') => writeFileSync(join(run, 'bin', name), `#!/usr/bin/env bun\n${setup}\nawait import(${JSON.stringify(fixture)});\n`, { mode: 0o700 });
wrapper('claude', "if (process.argv.includes('--desktop')) process.argv.push('--synthetic-desktop-import');");
if (process.env.VERIFY_HANDOFF_TIMEOUT === '1')
  writeFileSync(join(run, 'bin/script'), '#!/bin/sh\nexec /usr/bin/script "$@"\n', { mode: 0o700 });
else wrapper('script', "process.argv.push('--synthetic-desktop-import');");
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
writeFileSync(join(run, 'bin/ps'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
const settings = join(run, 'home/.claude/settings.json');
writeFileSync(settings, '{"permissions":{"defaultMode":"bypassPermissions"}}');
const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const originalSettings = digest(settings);
const rcId = crypto.randomUUID();
for (const args of [
  ['claude', '-p', '--session-id', rcId, '-n', desktopHelperTitle(rcId), '--permission-mode', 'auto', '--', CLAUDE_DESKTOP_UNIFIED_HELPER_BRIEF],
  ['script', '-q', '/dev/null', 'claude', '--desktop', '--resume', rcId],
]) {
  const result = spawnSync(args[0], args.slice(1), { cwd: join(run, 'workspace'), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}
const evidence: unknown[] = [];
const events = () => readFileSync(join(run, 'evidence/native-events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
const scope = join(run, 'home/Library/Application Support/Claude/claude-code-sessions/synthetic/account');
    const codexHome = join(run, 'home/.codex');
    mkdirSync(codexHome, { recursive: true });
    const native = new Database(join(codexHome, 'state_5.sqlite'));
    const codexRef = { adapter: 'codex-desktop', id: 'synthetic-provenance-codex' };
    const rollout = join(run, 'codex-rollout.jsonl');
    writeFileSync(rollout, JSON.stringify({ type: 'event_msg', timestamp: new Date().toISOString(), payload: { type: 'task_complete', turn_id: 'fixture' } }) + '\n');
    native.exec(`CREATE TABLE threads (id TEXT, name TEXT, title TEXT, first_user_message TEXT, cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT);
      CREATE TABLE projects (id TEXT, name TEXT, updated_at_ms INTEGER);
      CREATE TABLE project_roots (project_id TEXT, path TEXT);`);
    native.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(codexRef.id, 'Synthetic Codex', '', '', join(run, 'workspace'), 'desktop', 0, Date.now(), rollout);
    native.close();
const checkPlan = process.argv.includes('plan-check');
const app = await createDaemonApp({ config: getConfig({ port, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), ...(checkPlan ? { workspaceRoot: join(run, 'workspace') } : {}) }), verbose: false });
assert.notEqual(app.server.port, 8399);
let ws: WebSocket | undefined;
proof: try {
  await app.spaceRuntimeService.ready();
  ws = new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`, {
    headers: { authorization: `Bearer ${readLocalCredential(join(run, 'data/local-rpc.credential'))}` },
  } as unknown as string[]);
  await new Promise<void>((done, fail) => { ws!.onopen = () => done(); ws!.onerror = () => fail(new Error('connection failed')); });
  const rpc = <T>(name: string, input: unknown) => new Promise<T>((done, fail) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
      ws!.removeEventListener('message', receive);
      fail(new Error(`${name} timeout`));
    }, 150000);
    const receive = (event: MessageEvent) => {
      const reply = JSON.parse(String(event.data));
      if (reply.id !== id && reply.requestId !== id) return;
      ws!.removeEventListener('message', receive);
      clearTimeout(timer); evidence.push({ name, input, reply });
      if (reply.error) fail(new Error(JSON.stringify(reply.error))); else done(reply.data);
    };
    ws!.addEventListener('message', receive);
    ws!.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method: 'operation.invoke', data: { name, input }, timestamp: new Date().toISOString(), version: '1.0.0' }));
  });
  const caller = checkPlan ? 'neo:00000000-0000-4000-8000-000000000537' : 'synthetic-delivery-origin';
  await app.db.createSession({ id: caller, title: caller, workspacePath: join(run, 'workspace'), createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), status: 'active', config: { queryMode: 'manual' }, metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
  const initialFrames: Array<{ uuid: string; message: { content: string } }> = [];
  const heldReceipts: Array<{ orig_msg_id: string; status: string }> = [];
  const initialSocket = join(run, '9001.sock');
  const initialPeer = createServer(socket => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      buffer += chunk;
      if (!buffer.endsWith('\n')) return;
      const frame = JSON.parse(buffer); initialFrames.push(frame);
      const record = JSON.parse(readFileSync(join(scope, `local_${frame.session_id}.json`), 'utf8'));
      if (frame.message.content.includes('from-mode="bypass"') !== (record.permissionMode === 'bypassPermissions')) {
        heldReceipts.push({ orig_msg_id: frame.msg_id, status: 'held' });
        return;
      }
      const transcript = join(run, 'home/.claude/projects', record.cwd.replace(/[/.]/g, '-'), `${frame.session_id}.jsonl`);
      appendFileSync(transcript, JSON.stringify({ type: 'user', uuid: frame.uuid, timestamp: new Date().toISOString(), message: frame.message }) + '\n');
      appendFileSync(transcript, JSON.stringify({ type: 'assistant', uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), message: { content: [{ type: 'text', text: 'Initial direct completion' }], stop_reason: 'end_turn' } }) + '\n');
    });
  });
  await new Promise<void>(resolve => initialPeer.listen(initialSocket, resolve));
  chmodSync(initialSocket, 0o600);
  let started: Result<WorkStarted>;
  try {
    const input = { adapter: 'claude-desktop', from: `session:${caller}`, place: { machine: hostname(), folder: join(run, 'workspace'), name: 'Synthetic delivery project' }, title: 'TEST Desktop delivery worker', model: 'claude-opus-5-5', effort: 'medium', message: 'Initial delivery marker', provenance: true };
    const db = app.db.getDatabase();
    const store = new NeoAskTodoRepository(db);
    const asNeo = async (name: string, args: unknown) => {
      const result = await invokeOperation(app.sessionManager.getOperationRegistry(), name, args, {
        source: 'internal', role: 'neo', sessionId: caller,
      });
      assert(result.kind === 'completed', JSON.stringify(result));
      return result.value;
    };
    if (checkPlan) {
      await app.jobProcessor.stop();
      new NeoRepository(db).reserveBinding({ sessionId: caller, kind: 'neo', projectId: null });
      store.openMatter({ id: 'ask', projectId: null, sessionId: caller, originMessageId: 'neo-track:ask', title: 'Cache expiry', request: 'Plan cache expiry', createdAt: 1 });
      store.addTodo('plan', 'ask', { title: 'Plan cache expiry', doneWhen: 'Covers expiry', check: null, instruction: 'Design cache expiry', named: null }, 1);
      db.prepare("UPDATE neo_todos SET plan=1, approved_at=1 WHERE id='plan'").run();
      store.addTodo('step', 'ask', { title: 'Add expiry', doneWhen: 'Cache entries expire', check: null, instruction: 'Preserve cache keys', named: null, dependsOn: ['plan'] }, 1);
    }
    started = checkPlan
      ? await asNeo('work.start', { ...input, todoId: 'plan', role: 'check' }) as Result<WorkStarted>
      : await rpc<Result<WorkStarted>>('work.start', input);
    evidence.push({ initialDirectFrames: initialFrames, heldReceipts });
    assert(started.ok, JSON.stringify(started));
    assert.equal(heldReceipts.length, 0, 'Auto receiver must not hold the initial direct frame');
    assert.equal(initialFrames.length, 1, 'work.start must use the initial direct inbox');
    assert.equal(started.value.receipt?.inputId, initialFrames[0].uuid);
    assert(!events().some(e => e.kind === 'target-relay'), 'Initial task must not spawn a relay');
    assert(initialFrames[0].message.content.includes('Agent: claude-opus-5-5 (effort: medium) via Claude'));
    const provenanceBlock = `Worker provenance${initialFrames[0].message.content.split('Worker provenance')[1].split('\n\n')[0]}`;
    assert(Buffer.byteLength(provenanceBlock) <= 270, 'provenance block stays compact');
    if (checkPlan) {
      const signoff = () => asNeo('neo.question.ask', {
        askId: 'ask', kind: 'choice', todoId: 'plan', todos: ['step'],
        signoff: true, text: 'Approve the cache expiry step?', options: ['Approve'],
      });
      const before = await signoff() as { reason?: string };
      assert.match(before.reason ?? '', /^plan_check_missing/);
      const command = initialFrames[0].message.content.match(/From Bash use hyperneo send (.+?) "verdict and evidence"/)?.[1];
      assert(command, 'The first Desktop input must contain the generated check command');
      const args = command
        .replace('<neo>', caller)
        .replace('pass|fail', 'pass')
        .replace('<id,id,…>', 'step')
        .split(' ');
      const cli = Bun.spawn([process.execPath, 'packages/cli/main.ts', 'send', ...args, 'The step covers cache expiry.'], {
        env: { ...process.env, HYPERNEO_SESSION_ID: caller, CLAUDE_CODE_SESSION_ID: started.value.ref.id.replace(/^local_/, '') },
        stdout: 'pipe', stderr: 'pipe',
      });
      const [exit, stdout, stderr] = await Promise.all([cli.exited, new Response(cli.stdout).text(), new Response(cli.stderr).text()]);
      const receipt = JSON.parse(stdout);
      const recorded = store.getTodo('plan')?.planCheck;
      const after = await signoff() as { ok?: boolean; question?: { id: string } };
      evidence.push({ command, exit, receipt, stderr, recorded, signoffBefore: before, signoffAfter: after });
      console.log(`First-input plan check: CLI exit ${exit}, ${JSON.stringify(receipt)}, recorded checks ${Number(!!recorded)}, sign-off opened ${!!after.question}`);
      assert.equal(exit, 0, stderr || stdout);
      assert.equal(receipt.kind, 'accepted');
      assert(recorded && 'stepIds' in recorded);
      assert.equal(recorded.session, `claude-desktop:${started.value.ref.id}`);
      assert.deepEqual(recorded.stepIds, ['step']);
      assert(after.ok && after.question, JSON.stringify(after));
      break proof;
    }
    evidence.push({ initialDirectFrames: initialFrames });
  } finally {
    await new Promise<void>(resolve => initialPeer.close(() => resolve()));
  }
  assert(started.ok);
  const ref = started.value.ref;
  const recordPath = join(scope, `${ref.id}.json`);
  const record = JSON.parse(readFileSync(recordPath, 'utf8'));
  const statePath = join(run, 'evidence/native-sessions.json');
  const state = JSON.parse(readFileSync(statePath, 'utf8')) as Array<{ id: string; pid: number }>;
  const target = state.find(s => `local_${s.id}` === ref.id)!;
  const registrations = join(run, 'home/.claude/sessions');
  chmodSync(registrations, 0o700);
  const socketPath = join(registrations, `${target.pid}.sock`);
  const registration = join(registrations, `${target.pid}.json`);
  writeFileSync(registration, JSON.stringify({ ...JSON.parse(readFileSync(registration, 'utf8')), messagingSocketPath: socketPath }));
  const transcript = join(run, 'home/.claude/projects', record.cwd.replace(/[/.]/g, '-'), `${target.id}.jsonl`);
  let changeMode: string | undefined;
  const nativeDelivery = new EventEmitter();
  const waitForInput = (expected: string) => new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      nativeDelivery.off('input', onInput);
      reject(new Error(`Timed out waiting for native input: ${expected}`));
    }, 15_000);
    const onInput = (text: string) => {
      if (!text.includes(expected)) return;
      clearTimeout(timer);
      nativeDelivery.off('input', onInput);
      resolve(text);
    };
    nativeDelivery.on('input', onInput);
  });
  const peer = createServer(socket => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      buffer += chunk;
      if (!buffer.endsWith('\n')) return;
      const frame = JSON.parse(buffer);
      if (changeMode) {
        writeFileSync(recordPath, JSON.stringify({ ...JSON.parse(readFileSync(recordPath, 'utf8')), permissionMode: changeMode }));
        return;
      }
      const current = JSON.parse(readFileSync(recordPath, 'utf8'));
      if (frame.message.content.includes('from-mode="bypass"') !== (current.permissionMode === 'bypassPermissions')) {
        heldReceipts.push({ orig_msg_id: frame.msg_id, status: 'held' });
        return;
      }
      appendFileSync(transcript, JSON.stringify({ type: 'user', uuid: frame.uuid, timestamp: new Date().toISOString(), message: frame.message }) + '\n');
      appendFileSync(transcript, JSON.stringify({ type: 'assistant', uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), message: { content: [{ type: 'text', text: 'Direct completion' }], stop_reason: 'end_turn' } }) + '\n');
      nativeDelivery.emit('input', frame.message.content);
    });
  });
  await new Promise<void>(resolve => peer.listen(socketPath, resolve));
  chmodSync(socketPath, 0o600);
  try {
    const db = app.db.getDatabase();
    const store = new NeoAskTodoRepository(db), sessions = new NeoTodoSessionRepository(db);
    new NeoRepository(db).reserveBinding({ sessionId: caller, kind: 'neo', projectId: null });
    const handler = createOperationMcpHandler(() => app.sessionManager.getOperationRegistry(), () => ({ sessionId: caller, role: 'neo' }));
    const invokeTodo = async (name: string, input: unknown) => {
      const reply = await handler({ name, input });
      const result = JSON.parse(reply.content[0].text);
      evidence.push({ name, input, result });
      assert(!reply.isError && result.ok, JSON.stringify(result));
      return result;
    };
    appendFileSync(transcript, JSON.stringify({ type: 'assistant', uuid: crypto.randomUUID(), effort: 'medium', message: { model: 'claude-opus-5-5', content: [] } }) + '\n');
    const check = { pack: 'core', kind: 'evidence', params: { path: join(run, 'report.md') } };
    seedHistoricalAsk(store, caller, { title: 'Production bind', sourcePlan: null, request: 'Track coding work' });
    const opened = await invokeTodo('neo.matter.propose', withTodoOperationWork('neo.matter.propose', { title: 'Production bind', sourcePlan: null, goal: false, request: 'Track coding work', todos: [{ plan: false, after: [], title: 'Bound worker', instruction: 'Track the bound worker.', check, target: { verb: 'bind', ref } }] }));
    const boundId = opened.todos[0].id;
    assert.equal(sessions.readCard(boundId)?.model, 'claude-opus-5-5', 'production bind of an ask-open todo must refresh observed identity');
    assert.equal(sessions.readCard(boundId)?.effort, 'medium');
    const added = await invokeTodo('neo.todo.add', withTodoOperationWork('neo.todo.add', { plan: false, after: [], askId: opened.todos[0].matterId, title: 'Added binding', instruction: 'Track the added worker.', check, target: { verb: 'bind', ref } }));
    assert.equal(sessions.readCard(added.todo.id)?.model, 'claude-opus-5-5', 'production bind of an added todo must refresh observed identity');
    const replacementRef = { adapter: 'claude-desktop', id: `local_${rcId}` };
    const replacementTranscript = join(run, 'home/.claude/projects', join(run, 'workspace').replace(/[/.]/g, '-'), `${rcId}.jsonl`);
    appendFileSync(replacementTranscript, JSON.stringify({ type: 'assistant', uuid: crypto.randomUUID(), perTurnEffort: 'high', message: { model: 'claude-sonnet-5', content: [] } }) + '\n');
    const replaced = await invokeTodo('neo.todo.add', withTodoOperationWork('neo.todo.add', { plan: false, after: [], askId: opened.todos[0].matterId, title: 'Replacement binding', instruction: 'Track the replacement worker.', check, target: { verb: 'bind', ref: replacementRef } }));
    assert.equal(sessions.readCard(replaced.todo.id)?.model, 'claude-sonnet-5', 'production bind must read the named worker');
    assert.equal(sessions.readCard(replaced.todo.id)?.effort, 'high');
    evidence.push({ productionBind: sessions.readCard(boundId), productionAddedBind: sessions.readCard(added.todo.id), productionReplacementBind: sessions.readCard(replaced.todo.id) });
    const askId = crypto.randomUUID();
    store.openMatter({ id: askId, sessionId: caller, projectId: null, originMessageId: `neo-track:${askId}`, title: 'Provenance', sourcePlan: null, request: 'Write code and a report', createdAt: Date.now() });
    const todo = store.addTodo(crypto.randomUUID(), askId, { title: 'File evidence coding', doneWhen: 'report exists', check: { pack: 'core', kind: 'evidence', params: { path: join(run, 'report.md') } }, instruction: 'Write code and a report', named: null }, Date.now());
    sessions.bind(todo.id, ref, Date.now());
    sessions.recordRef(todo.id, ref, Date.now(), undefined, { model: 'stale', effort: 'low' });
    store.updateTodo(todo, { state: 'doing' }, Date.now());
    const runner = createNeoTodoRunner({
      write: gatewayFor(db).run.bind(gatewayFor(db)), store, sessions,
      limits: () => ({ running: 99, perGroup: 99 }), packs: () => [], tell: async () => {}, attend: async () => {}, changed: () => {},
      invoke: async (_caller, name, input) => ({ kind: 'completed', value: await rpc(name, { ...input, from: `session:${caller}` }) }),
    });
    const snapshot = (model: string, effort?: string) => appendFileSync(transcript, JSON.stringify({ type: 'assistant', uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), ...(effort ? { perTurnEffort: effort } : {}), message: { model, content: [{ type: 'text', text: 'Untrusted body effort: low' }] } }) + '\n');
    const openings = new Set<string>();
    for (const [model, effort] of [['claude-opus-5-5', 'medium'], ['claude-sonnet-5', 'high'], ['claude-sonnet-5', undefined]]) {
      snapshot(model!, effort);
      const [task, result] = await Promise.all([
        waitForInput('Continue the programming task.'),
        runner.proceed(todo.id, 'Continue the programming task.'),
      ]);
      assert(result.ok, JSON.stringify(result));
      assert.match(task, /^<cross-session-message [^\n]*>\nWorker delivery: [\da-f-]{36}\nContinue the programming task\.\n<\/cross-session-message>$/);
      const opening = sessions.readSent(todo.id)?.opening;
      assert(opening && task.includes(opening), 'stored opening must occur in the native task input');
      assert(!openings.has(opening), 'native follow-ups must have distinct delivery openings');
      openings.add(opening);
      const card = sessions.readCard(todo.id)!;
      assert.equal(card.model, model); assert.equal(card.effort, effort ?? null);
      sessions.bind(todo.id, ref, Date.now());
      assert.equal(sessions.readCard(todo.id)?.model, model);
      evidence.push({ deliveredTask: task, card });
    }
    if (process.argv.includes('--merge-facts')) {
      for (const args of [['init', '-q'], ['remote', 'add', 'origin', 'https://github.com/synthetic/reviewed.git']]) {
        const result = spawnSync('git', args, { cwd: record.cwd, encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
      }
      await readWorkspaceIdentity(record.cwd, true);
      const finishFixtureTodo = (id: string) => store.updateTodo(store.getTodo(id)!, { state: 'done' }, Date.now());
      for (const id of [boundId, added.todo.id, todo.id]) finishFixtureTodo(id);
      for (const [key, value] of Object.entries({ mergePolicy: 'review_bot', reviewBot: 'hyperneo-ai-test', humanSignoff: ['docs/design/**'] }))
        assert.deepEqual(await rpc('pack.preferences.set', { pack: 'coding', scope: { kind: 'repo', key: 'synthetic/reviewed' }, key, value }), { ok: true });
      const startCodingTodo = (instruction: string, emptyMerge = false) => Promise.all([
        waitForInput(instruction),
        invokeTodo('neo.todo.add', withTodoOperationWork('neo.todo.add', { plan: false, after: [], askId: opened.todos[0].matterId, title: 'Coding merge facts', instruction, ...(emptyMerge ? { named: { repository: 'synthetic/reviewed' } } : {}), check: emptyMerge ? { pack: 'coding', kind: 'pr_merged', params: {} } : { pack: 'coding', kind: 'pr_approved', params: { url: 'https://github.com/synthetic/reviewed/pull/78' } }, target: { verb: 'send', ref } })),
      ]);
      const [deliveredMergeFacts, firstCodingTodo] = await startCodingTodo('Review https://github.com/synthetic/reviewed/pull/78.');
      evidence.push({ deliveredMergeFacts });
      assert(deliveredMergeFacts.includes('synthetic/reviewed merge policy: review_bot; review bot: hyperneo-ai-test; human sign-off: docs/design/**; merge by: owner'), deliveredMergeFacts);
      finishFixtureTodo(firstCodingTodo.todo.id);
      assert.deepEqual(await rpc('pack.preferences.set', { pack: 'coding', scope: { kind: 'repo', key: 'synthetic/reviewed' }, key: 'mergeBy', value: 'daemon' }), { ok: true });
      const [goalOnlyMergeFacts] = await startCodingTodo('Review https://github.com/other/unrelated/pull/1.', true);
      evidence.push({ goalOnlyMergeFacts });
      assert(goalOnlyMergeFacts.includes('synthetic/reviewed merge policy: review_bot; review bot: hyperneo-ai-test; human sign-off: docs/design/**; merge by: daemon'), goalOnlyMergeFacts);
      assert(!goalOnlyMergeFacts.includes('other/unrelated merge policy:'), goalOnlyMergeFacts);

    }
    const codexStatus = await rpc<Result<WorkDetail>>('work.status', { ref: codexRef });
    assert(codexStatus.ok, JSON.stringify(codexStatus));
    assert.equal(codexStatus.value.model, undefined);
    assert.equal(codexStatus.value.effort, undefined);
    const codexTodo = store.addTodo(crypto.randomUUID(), askId, { title: 'Codex observation retention', doneWhen: 'confirmed identity retained', check, instruction: null, named: null }, Date.now());
    sessions.bind(codexTodo.id, codexRef, Date.now());
    sessions.recordRef(codexTodo.id, codexRef, Date.now(), undefined, { model: 'gpt-6.1-sol', effort: 'high' });
    await runner.refreshIdentity(codexTodo.id);
    assert.equal(sessions.readCard(codexTodo.id)?.model, 'gpt-6.1-sol', 'identity-silent real Codex status must retain the confirmed model');
    assert.equal(sessions.readCard(codexTodo.id)?.effort, 'high');
    evidence.push({ codexStatus, retainedCodexIdentity: sessions.readCard(codexTodo.id) });
    sessions.bind(todo.id, { ...ref, id: 'replacement' }, Date.now());
    assert.equal(sessions.readCard(todo.id)?.model, null);
    assert.equal(sessions.readCard(todo.id)?.effort, null);
    console.log('PASS: the start input contains observed identity; three native follow-ups carry only their instructions and distinct IDs. Status tracks changed and unknown effort; bind preserves or clears identity.');
  } finally {
    await new Promise<void>(resolve => peer.close(() => resolve()));
  }
} finally {
  if (ws?.readyState === WebSocket.OPEN) {
    const closed = new Promise<void>(resolve => ws!.addEventListener('close', () => resolve(), { once: true })); ws.close(); await closed;
  }
  await app.cleanup();
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
}
