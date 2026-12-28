import { observeSlowFile } from './slow-file.ts';
import { workerWorkEnvironment, workerWorkLocations } from '../../../packages/daemon/src/lib/work-locations.ts';
import { receipt } from '../../../packages/daemon/src/lib/work-cleanup/output-ownership.ts';
import { strict as assert } from 'node:assert';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import type { FindWorkResultSchema } from '../../../packages/daemon/src/lib/drivers/find-operation.ts';
import type { Result, WorkDelivery, WorkDetail, WorkStarted, WorkTurnFact } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { recordWorkerStarted } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';
import { workerInputWrites } from '../../../packages/daemon/src/storage/repositories/worker-input-worker.ts';
import { queueNextTodo } from './worker-reuse-todo.ts';
import { copilotFolder, copilotSession, prepareCopilotFixture } from '../../../packages/daemon/tests/helpers/copilot-fixture.ts';
import type { z } from 'zod';
import { startCopilotDesktopPeer, verifyCopilotDesktopControl } from './copilot-desktop-control-peer.ts';

const [portText, requestedMode, run] = process.argv.slice(2);
const slowJournal = requestedMode === 'slow-journal';
const slowHistory = requestedMode === 'slow-history';
const slowChannel = requestedMode === 'slow-channel';
const slowCatalog = requestedMode === 'slow-catalog';
const mode = slowJournal || slowHistory || slowCatalog ? 'desktop' : slowChannel ? 'control' : requestedMode;
const port = Number(portText);
assert(run && Number.isInteger(port) && port > 0 && port !== 8399);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const startupPolicies = ['permission-fallback', 'mode-fallback', 'permission-rejected', 'mode-rejected', 'managed-defaults'] as const;
const startupPolicy = startupPolicies.find(policy => mode === `control-${policy}`);
const startupModes = ['control-defaults', 'control-manual', ...startupPolicies.map(policy => `control-${policy}`)];
const existingCargo = mode === 'worker-existing-cargo-outputs';
const desktopOnlyControl = ['control', 'cold-control', 'late-delivery', 'compact-failure', 'compact-refused', 'todo-release', 'worker-outputs', 'worker-cargo-outputs', 'worker-existing-cargo-outputs', ...startupModes];
assert(['desktop', 'questions', 'cli', 'both', 'cli-failure', 'both-control', 'both-cold-control', ...desktopOnlyControl].includes(mode));
const home = join(run, 'home');
const cli = !['desktop', 'questions', ...desktopOnlyControl].includes(mode);
const desktop = mode !== 'cli';
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
if (cli) {
  prepareCopilotFixture(run, mode === 'both-control' ? ['--durable-inputs'] : []);
  process.env.COPILOT_CLI_PATH = join(run, 'bin/copilot');
  if (mode === 'cli-failure') writeFileSync(join(home, 'copilot-list-failure'), '');
}
const state = join(home, '.copilot/data.db');
if (desktop) {
  const history = join(home, '.copilot/session-state', copilotSession);
  mkdirSync(history, { recursive: true });
  const db = new Database(state);
  try {
    db.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, main_repo_path TEXT);
      CREATE TABLE worktrees (id TEXT PRIMARY KEY, path TEXT);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, updated_at TEXT,
        is_running INTEGER, was_interrupted INTEGER, archived_at TEXT,
        execution_location TEXT, provisional INTEGER);
      CREATE TABLE workspaces (id TEXT PRIMARY KEY, session_id TEXT UNIQUE, project_id TEXT,
        worktree_id TEXT, name TEXT, source_path TEXT, archived_at TEXT,
        host_id TEXT, workspace_type TEXT);
      INSERT INTO projects VALUES ('p', 'Desktop project', '/synthetic/copilot-project');
      INSERT INTO sessions VALUES ('${copilotSession}', 'Desktop title',
        '2026-11-19T15:00:01Z', 0, 0, NULL, 'local', 0);
      INSERT INTO workspaces VALUES ('desktop-workspace', '${copilotSession}', 'p',
        NULL, 'Desktop', NULL, NULL, 'local', 'folder');
    `);
  } finally {
    db.close();
  }
  const events = [
    { type: 'session.start', data: { context: { cwd: copilotFolder } } },
    { type: 'user.message', data: { messageId: 'zero', interactionId: 'other', content: 'Other input' } },
    { type: 'assistant.message', data: { messageId: 'other-reply', interactionId: 'other', content: 'Other reply' } },
    { type: 'user.message', data: { messageId: 'one', interactionId: 'turn', content: 'MARKER\nInput' } },
    { type: 'assistant.message', data: { messageId: 'two', interactionId: 'turn', content: 'Reply' } },
    { type: 'session.idle', data: {} },
  ];
  writeFileSync(join(history, 'events.jsonl'), events.map((event, i) =>
    JSON.stringify({ ...event, timestamp: `2026-11-19T15:00:0${i}Z` })).join('\n') + '\n');
}
const before = desktop ? readFileSync(state) : null;
const cold = mode === 'cold-control' || mode === 'both-cold-control';
const launchLog = join(run, 'desktop-launches');
if (cold) {
  mkdirSync(join(home, 'Applications/GitHub Copilot.app'), { recursive: true });
  writeFileSync(join(run, 'bin/open'), `#!/bin/sh\n[ "$*" = '-g -b com.github.githubapp' ] || exit 1\necho launch >> '${launchLog}'\n`, { mode: 0o700 });
}
const compaction = mode === 'compact-failure' ? 'failed' : mode === 'compact-refused' ? 'refused' : 'applied';
const peer = ['both-control', 'both-cold-control', ...desktopOnlyControl].includes(mode)
  ? await startCopilotDesktopPeer(home, state, compaction, mode === 'both-control', startupPolicy, cold)
  : undefined;
let advertised = 0;
const advertiseAfterLaunch = cold ? setInterval(() => {
  if (!existsSync(launchLog)) return;
  const launches = readFileSync(launchLog, 'utf8').trim().split('\n').length;
  if (launches === advertised) return;
  advertised = launches;
  peer?.advertise();
}, 100) : undefined;
globalThis.fetch = (() => { throw new Error('External HTTP disabled'); }) as typeof fetch;
process.chdir(run);
const app = await createDaemonApp({
  config: getConfig({ port, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'forced-cli') }),
  verbose: false,
});
let socket: WebSocket | undefined;
let calls = 0;
try {
  const ws = createLocalSocket(`ws://127.0.0.1:${port}/ws`);
  socket = ws;
  await new Promise<void>((done, fail) => {
    ws.onopen = () => done();
    ws.onerror = () => fail(new Error('Isolated RPC connection failed'));
  });
  function rpc<T>(name: string, input: object): Promise<T> {
    calls++;
    return new Promise((done, fail) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => fail(new Error(`${name} timed out`)), 20000);
      const receive = (event: MessageEvent) => {
        const reply = JSON.parse(String(event.data));
        if (reply.id !== id && reply.requestId !== id) return;
        ws.removeEventListener('message', receive);
        clearTimeout(timer);
        if (reply.error) fail(new Error(JSON.stringify(reply.error)));
        else done(reply.data);
      };
      ws.addEventListener('message', receive);
      ws.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method: 'operation.invoke',
        data: { name, input }, timestamp: new Date().toISOString(), version: '1.0.0' }));
    });
  }
  const adapter = 'copilot-cli';
  const listAdapters = () => rpc<Result<{ id: string; displayName?: string; copilotClients?: string[]; capabilities: string[]; steerBehavior?: string }[]>>('work.adapters', {});
  const registered = slowChannel
    ? await observeSlowFile(run, join(home, '.copilot/run/ws.port'), 'open', listAdapters)
    : await listAdapters();
  assert(registered.ok);
  const listed = registered.value.filter((entry) => entry.id.startsWith('copilot-'));
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, adapter);
  assert.equal(listed[0].displayName, 'Copilot');
  assert.deepEqual(listed[0].copilotClients, [...(peer ? ['desktop'] : []), ...(cli ? ['cli'] : [])]);
  assert.equal(listed[0].capabilities.includes('start'), cli || !!peer);
  assert.equal(listed[0].capabilities.includes('steer'), cli || !!peer);
  if (mode === 'questions') {
    const ref = { adapter, id: copilotSession };
    const at = Date.now();
    const file = join(home, '.copilot/session-state', ref.id, 'events.jsonl');
    const event = (type: string, data: object, n: number) =>
      appendFileSync(file, JSON.stringify({ type, data, timestamp: new Date(at + n).toISOString() }) + '\n');
    const appDb = new Database(state);
    try {
      appDb.prepare('UPDATE sessions SET is_running = 1, updated_at = ? WHERE id = ?')
        .run(new Date(at + 2).toISOString(), ref.id);
    } finally {
      appDb.close();
    }
    const { sessionId } = await rpc<{ sessionId: string }>('neo.open', {});
    const db = app.db.getDatabase();
    const asks = new NeoAskTodoRepository(db);
    const workers = new NeoTodoSessionRepository(db);
    asks.openMatter({ id: 'question-ask', sessionId, projectId: null, originMessageId: null,
      title: 'Choose fixture destination', request: 'Prepare the release', createdAt: at });
    const todo = asks.addTodo('question-todo', 'question-ask', {
      title: 'Prepare release', doneWhen: 'Ready', check: null, instruction: 'Prepare release', named: null,
    }, at);
    workers.create(todo.id, { verb: 'adopt', ref });
    workers.recordRef(todo.id, ref, at);
    asks.updateTodo(todo, { state: 'doing', report: 'Started', startedAt: at }, at);

    const question = 'Which destination should I use?';
    const options = ['Staging', 'Production'];
    event('user.message', { messageId: 'kickoff', interactionId: 'fixture', content: 'Prepare release' }, 1);
    event('tool.execution_start', { toolName: 'ask_user', toolCallId: 'choice', arguments: { question, choices: options } }, 2);
    const status = () => rpc<Result<WorkDetail>>('work.status', { ref, since: at });
    const waitJob = async (id: string) => {
      const deadline = Date.now() + 12_000;
      while (app.jobQueue.getJob(id)?.status !== 'completed' && Date.now() < deadline)
        await Bun.sleep(50);
      assert.equal(app.jobQueue.getJob(id)?.status, 'completed', id);
    };
    const runJob = (queue: string, payload: object) =>
      waitJob(app.jobQueue.enqueue({ queue, payload, runAt: Date.now() }).id);
    const refresh = async () => {
      await runJob('work.sessions.sync.adapter', { adapter });
      await runJob('neo.work.driver.refresh', { scope: 'neo' });
    };
    const wakes = () => app.jobQueue.listJobs({ queue: 'mailbox' })
      .map(({ payload }) => JSON.stringify(payload))
      .filter((payload) => payload.includes('paused on a native prompt'));
    const pending = await status();
    await refresh();
    const staged = workers.readNudge(todo.id)?.workerQuestion;
    const neo = (name: string, input: object) =>
      invokeOperation(app.sessionManager.getOperationRegistry(), name, input, { source: 'mcp', role: 'neo', sessionId });
    const relay = await neo('neo.question.ask', { kind: 'relay', todoId: todo.id, text: question, options });
    const cards = asks.listQuestions('question-ask').filter((card) => card.state === 'open');
    const evidence = { pending, staged, relay, cards, wakes: wakes() };
    mkdirSync(join(run, 'evidence'), { recursive: true });
    writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
    assert(pending.ok && pending.value.status === 'needs_you', JSON.stringify(evidence));
    assert.equal(pending.value.turnQuestion?.text, question);
    assert.deepEqual(pending.value.turnQuestion?.actions, options);
    assert.equal(staged?.title, question);
    assert.deepEqual(staged?.options, options);
    assert.equal(wakes().length, 1);
    assert.match(wakes()[0], /Which destination should I use.*Staging.*Production/);
    assert.equal(cards.length, 1);
    assert.deepEqual(cards[0].options, ['I answered in the app']);
    assert.match(cards[0].document ?? '', /Staging[\s\S]*Production/);
    const publicCard = await rpc<{ question: typeof cards[number]; answerDelivery: unknown[] }>(
      'neo.question.get', { questionId: cards[0].id },
    );
    assert.equal(publicCard.question.state, 'open');
    assert.equal(publicCard.question.sourceSession?.link, 'ghapp://sessions/desktop-workspace');
    assert.deepEqual(publicCard.answerDelivery, []);
    assert.equal(asks.getTodo(todo.id)?.blockedBy, 'waiting');
    const refused = await neo('neo.todo.continue', { todoId: todo.id, message: 'Use Staging.' });
    assert.match(JSON.stringify(refused), /needs_you/);
    await refresh();
    assert.equal(asks.listQuestions('question-ask').filter((card) => card.state === 'open').length, 1);
    assert.equal(wakes().length, 1);

    event('tool.execution_complete', { toolCallId: 'choice', result: {} }, 3);
    const answered = await status();
    assert(answered.ok && answered.value.status === 'running' && !answered.value.turnQuestion);
    await refresh();
    const retired = await rpc<typeof publicCard>('neo.question.get', { questionId: cards[0].id });
    assert.equal(retired.question.state, 'retired');
    event('permission.requested', {
      requestId: 'approval', permissionRequest: { kind: 'shell', intention: 'Inspect release files' },
    }, 4);
    event('session.idle', {}, 5);
    const approval = await status();
    assert(approval.ok && approval.value.status === 'needs_you', JSON.stringify(approval));
    assert.match(approval.value.turnQuestion?.text ?? '', /Inspect release files/);
    const withoutAnchor = await rpc<Result<WorkDetail>>('work.status', { ref });
    assert(withoutAnchor.ok && withoutAnchor.value.turnQuestion?.id === approval.value.turnQuestion?.id);
    await refresh();
    const approvalRelay = await neo('neo.question.ask', {
      kind: 'relay', todoId: todo.id, text: 'Review the release inspection approval.', options: [],
    });
    const approvalCard = asks.listQuestions('question-ask').find((card) => card.state === 'open');
    assert(approvalCard, JSON.stringify(approvalRelay));
    assert.equal(wakes().length, 2);
    assert(wakes().some((payload) => payload.includes('Inspect release files')));
    assert.deepEqual(approvalCard.options, ['I answered in the app']);
    event('permission.completed', { requestId: 'approval', result: { kind: 'denied' } }, 6);
    const settled = await status();
    assert(settled.ok && settled.value.status === 'running' && !settled.value.turnQuestion);
    await refresh();
    const retiredApproval = await rpc<typeof publicCard>('neo.question.get', { questionId: approvalCard.id });
    assert.equal(retiredApproval.question.state, 'retired');
    event('tool.execution_start', { toolName: 'ask_user', toolCallId: 'native-tool', arguments: { question } }, 7);
    event('user_input.requested', { requestId: 'native-choice', toolCallId: 'native-tool', question, choices: options }, 8);
    event('elicitation.requested', {
      requestId: 'native-form', message: 'Choose a rollout tier.',
      requestedSchema: { type: 'object', properties: { tier: { enum: ['Preview', 'General'] } } },
    }, 9);
    event('user_input.completed', { requestId: 'unrelated' }, 10);
    const journalForm = await status();
    assert(journalForm.ok && journalForm.value.status === 'needs_you');
    assert.equal(journalForm.value.turnQuestion?.id, 'elicitation:native-form');
    assert.deepEqual(journalForm.value.turnQuestion?.actions, ['Preview', 'General']);
    event('elicitation.completed', { requestId: 'native-form' }, 11);
    const journalChoice = await status();
    assert(journalChoice.ok && journalChoice.value.status === 'needs_you');
    assert.equal(journalChoice.value.turnQuestion?.id, 'user_input:native-choice');
    assert.deepEqual(journalChoice.value.turnQuestion?.actions, options);
    event('user_input.completed', { requestId: 'native-choice' }, 12);
    const journalSettled = await status();
    assert(journalSettled.ok && journalSettled.value.status === 'running' && !journalSettled.value.turnQuestion);
    event('assistant.message', { messageId: 'reply', interactionId: 'fixture', content: 'Release prepared.' }, 13);
    event('session.idle', {}, 14);
    const finished = await status();
    assert(finished.ok && finished.value.turnEnds?.some((turn) => turn.message === 'Release prepared.'));
    writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify({
      ...evidence, wakes: wakes(), publicCard, refused, answered, retired, approval, withoutAnchor, approvalRelay, approvalCard, settled, retiredApproval, journalForm, journalChoice, journalSettled, finished,
    }, null, 2));
  } else if ((mode === 'worker-cargo-outputs' || existingCargo) && peer) {
    await app.spaceRuntimeService.ready();
    await app.jobProcessor.stop();
    const folder = join(run, 'workspace');
    mkdirSync(folder);
    const { HYPERNEO_BUILDS: builds, CARGO_BUILD_BUILD_DIR: cargo } = workerWorkEnvironment(folder);
    const unrelated = join(builds, 'other', 'keep.o');
    if (existingCargo) {
      mkdirSync(workerWorkLocations(folder).scratch, { recursive: true });
      mkdirSync(dirname(unrelated), { recursive: true });
      writeFileSync(unrelated, 'unrelated object');
    }
    const started = await rpc<Result<WorkStarted>>('work.start', {
      adapter, copilotClient: 'desktop', title: 'Cargo fixture', message: 'Start the fixture',
      model: 'desktop-model', effort: 'high', place: { machine: hostname(), folder, name: 'Fixture' },
    });
    assert(started.ok, JSON.stringify(started));
    const { ref } = started.value;
    const claimed = existsSync(receipt(builds));
    const files = [
      '.rustc_info.json',
      'debug/.cargo-build-lock',
      'debug/.fingerprint/example-0123456789abcdef/bin-example.json',
      'debug/deps/example-0123456789abcdef.d',
      'debug/incremental/example-abc/s-pass/query-cache.bin',
    ].map(file => join(cargo, file));
    for (const file of files) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, 'cargo intermediate');
    }
    const tag = join(cargo, 'CACHEDIR.TAG');
    const signature = 'Signature: 8a477f597d28d172789f06886806bc55';
    writeFileSync(tag, signature);
    const backup = join(cargo, 'source.keep');
    writeFileSync(backup, 'retained backup');
    writeFileSync(join(folder, 'draft.txt'), 'source stays');
    const id = 'cargo-peer';
    const now = new Date().toISOString();
    await app.db.createSession({
      id, title: id, workspacePath: folder, createdAt: now, lastActiveAt: now,
      status: 'active', config: { queryMode: 'manual' },
      metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
    });
    recordWorkerStarted(app.db.getDatabase(), { adapter: 'hyperneo', id }, {
      startedBy: 'fixture', machine: hostname(), folder, harness: 'hyperneo',
    });
    const stopped = await rpc<Result<{ stopped: boolean }>>('work.stop', { ref });
    assert(stopped.ok && stopped.value.stopped, JSON.stringify(stopped));
    const archived = await rpc<Result<{ archived: boolean }>>('neo.session.archive', { ref });
    assert(archived.ok && archived.value.archived, JSON.stringify(archived));
    await rpc('work.cleanup.sweep', {});
    const live = files.filter(existsSync).length;
    if (existingCargo) writeFileSync(tag, 'invalid cache tag');
    const archivedPeer = await rpc<Result<{ archived: boolean }>>('neo.session.archive', { ref: { adapter: 'hyperneo', id } });
    assert(archivedPeer.ok && archivedPeer.value.archived, JSON.stringify(archivedPeer));
    await rpc('work.cleanup.sweep', {});
    const untagged = files.filter(existsSync).length;
    if (existingCargo) {
      writeFileSync(tag, signature);
      await rpc('work.cleanup.sweep', {});
    }
    const observed = { claimed, written: files.length, live, archived: files.filter(existsSync).length };
    mkdirSync(join(run, 'evidence'), { recursive: true });
    writeFileSync(join(run, 'evidence/cargo.json'), JSON.stringify(observed));
    console.log(JSON.stringify(observed));
    assert.equal(readFileSync(join(folder, 'draft.txt'), 'utf8'), 'source stays');
    assert.equal(readFileSync(backup, 'utf8'), 'retained backup');
    assert(existsSync(tag));
    if (existingCargo) {
      assert.equal(untagged, files.length);
      assert.equal(readFileSync(unrelated, 'utf8'), 'unrelated object');
      assert(!existsSync(receipt(builds)));
    } else assert(existsSync(receipt(builds)));
    assert.deepEqual(observed, { claimed: !existingCargo, written: files.length, live: files.length, archived: 0 });
  } else if (mode === 'worker-outputs' && peer) {
    const folder = join(run, 'workspace');
    mkdirSync(folder);
    const db = app.db.getDatabase();
    const asks = new NeoAskTodoRepository(db);
    const now = Date.now();
    const ask = asks.openMatter({ id: 'release-ask', sessionId: 'release-neo', projectId: null,
      originMessageId: null, title: 'Copilot release', request: 'Release the fixture', createdAt: now });
    const todo = asks.addTodo('release-todo', ask.id, { title: 'Copilot release', doneWhen: 'Done',
      check: null, instruction: null, named: null }, now);
    const result = await invokeOperation(app.sessionManager.getOperationRegistry(), 'work.start', {
      todoId: todo.id,
      adapter, copilotClient: 'desktop', title: 'Release fixture', message: 'Start the fixture',
      model: 'desktop-model', effort: 'high', place: { machine: hostname(), folder, name: 'Fixture' },
    }, { source: 'internal', sessionId: ask.sessionId });
    assert(result.kind === 'completed', JSON.stringify(result));
    const started = result.value as Result<WorkStarted>;
    assert(started.ok, JSON.stringify(started));
    const locations = workerWorkLocations(folder, todo.id);
    assert(peer.opening.includes('Start the fixture'));
    assert(peer.opening.includes(locations.builds), 'Desktop receives its build folder');
    assert(peer.opening.includes(locations.scratch), 'Desktop receives its scratch folder');
    assert.equal(peer.opening.split('## Runtime Location').length, 2);
    assert(existsSync(locations.builds) && existsSync(locations.scratch));
    mkdirSync(join(run, 'evidence'), { recursive: true });
    writeFileSync(join(run, 'evidence/opening.txt'), peer.opening);
    assert.match(peer.opening, /fresh subfolders for each job/i, 'Jobs isolate their disposable files');
    assert.match(peer.opening, /CARGO_BUILD_BUILD_DIR/, 'Jobs isolate Cargo intermediates');
    assert.match(peer.opening, /on success, failure or interruption/i);
    assert.match(peer.opening, /wait for its child processes to exit/);
    assert.match(peer.opening, /remove only the disposable subfolders that job created/);
    assert.match(peer.opening, /Before reporting done or failed, stop every VM or guest you started for this job/);
  } else if (mode === 'late-delivery' && peer) {
    const folder = join(run, 'workspace');
    mkdirSync(folder);
    const started = await rpc<Result<WorkStarted>>('work.start', {
      adapter, copilotClient: 'desktop', title: 'Queued fixture', message: 'Start the fixture',
      model: 'desktop-model', effort: 'high', place: { machine: hostname(), folder, name: 'Fixture' },
    });
    assert(started.ok, JSON.stringify(started));
    const { ref } = started.value;
    const stopped = await rpc<Result<{ stopped: boolean }>>('work.stop', { ref });
    assert(stopped.ok && stopped.value.stopped, JSON.stringify(stopped));
    peer.withdrawAdvertisement();
    const unavailable = await listAdapters();
    assert(unavailable.ok && !unavailable.value.find(({ id }) => id === adapter)?.capabilities.includes('send'));
    const messages = () => peer.messages.filter((message) => message === 'send_message').length;
    const before = messages();
    const inputId = await app.db.gateway.call(workerInputWrites, 'accept',
      { ref, message: 'Deliver after Desktop returns' }, 'session:fixture-worker',
      { source: 'internal', sessionId: 'fixture-worker', quietRefusal: true });
    const job = () => app.jobQueue.listJobs({ queue: 'worker_input' }).find(({ payload }) => payload.inputId === inputId);
    const waitFor = async (check: () => boolean) => {
      const deadline = Date.now() + 10_000;
      while (!check() && Date.now() < deadline) await Bun.sleep(50);
      assert(check(), JSON.stringify(job()));
    };
    await waitFor(() => job()?.status === 'pending' && !!job()?.error);
    assert.equal(messages(), before);
    peer.advertise();
    app.db.getDatabase().prepare("UPDATE job_queue SET run_at = 0 WHERE id = ? AND status = 'pending'").run(job()!.id);
    await waitFor(() => job()?.status === 'completed' || !!job()?.error && job()!.runAt > Date.now());
    assert.equal(messages() - before, 1, JSON.stringify(job()));
    assert.equal(job()?.status, 'completed');

    peer.withdrawAdvertisement();
    const withdrawn = await listAdapters();
    assert(withdrawn.ok && !withdrawn.value.find(({ id }) => id === adapter)?.capabilities.includes('archive'));
    peer.advertise();
    const archived = await rpc<Result<{ archived: boolean }>>('neo.session.archive', { ref });
    assert.deepEqual(archived, { ok: true, value: { archived: true } });
    assert.equal(peer.messages.filter((message) => message === 'archive_workspace').length, 1);
    console.log('PASS Copilot Desktop restart: 1 queued send and 1 archive request');
  } else if (mode === 'todo-release' && peer) {
    const folder = join(run, 'workspace');
    mkdirSync(folder);
    const started = await rpc<Result<WorkStarted>>('work.start', {
      adapter, copilotClient: 'desktop', title: 'Release fixture', message: 'Start the fixture',
      model: 'desktop-model', effort: 'high', place: { machine: hostname(), folder, name: 'Fixture' },
    });
    assert(started.ok, JSON.stringify(started));
    const { ref } = started.value;
    const stopped = await rpc<Result<{ stopped: boolean }>>('work.stop', { ref });
    assert(stopped.ok && stopped.value.stopped, JSON.stringify(stopped));
    const db = app.db.getDatabase();
    const asks = new NeoAskTodoRepository(db);
    const workers = new NeoTodoSessionRepository(db);
    const now = Date.now();
    const ask = asks.openMatter({ id: 'release-ask', sessionId: 'release-neo', projectId: null,
      originMessageId: null, title: 'Copilot release', request: 'Release the fixture', createdAt: now });
    const todo = asks.addTodo('release-todo', ask.id, { title: 'Copilot release', doneWhen: 'Done',
      check: null, instruction: null, named: null }, now);
    workers.create(todo.id, { verb: 'start', adapter });
    workers.recordRef(todo.id, ref);
    recordWorkerStarted(db, ref, { startedBy: ask.sessionId, todoId: todo.id, machine: 'fixture', harness: adapter });
    asks.updateTodo(todo, { state: 'done', finishedAt: now }, now);
    const job = app.jobQueue.enqueue({ queue: 'neo.work.driver.refresh', payload: { scope: 'neo' }, runAt: now });
    const deadline = Date.now() + 20_000;
    while (app.jobQueue.getJob(job.id)?.status !== 'completed' && Date.now() < deadline)
      await Bun.sleep(100);
    assert.equal(app.jobQueue.getJob(job.id)?.status, 'completed');
    const status = await rpc<Result<WorkDetail>>('work.status', { ref, since: now });
    assert(status.ok, JSON.stringify(status));
    const observed = { archived: !!status.value.archived, requests: peer.messages.filter((message) => message === 'archive_workspace').length };
    mkdirSync(join(run, 'evidence'), { recursive: true });
    writeFileSync(join(run, 'evidence/copilot-release.json'), JSON.stringify(observed));
    console.log(JSON.stringify(observed));
    assert.deepEqual(observed, { archived: true, requests: 1 });
  } else if (peer) {
    const folder = join(run, 'forced-cli');
    mkdirSync(folder);
    const messageCount = peer.messages.length;
    const forced = await rpc<Result<WorkStarted>>('work.start', {
      adapter, copilotClient: 'cli', title: 'Explicit CLI', model: 'synthetic-effort-model', effort: 'medium', message: 'settled',
      place: { machine: hostname(), folder, name: 'Fixture' },
    });
    assert.equal(peer.messages.length, messageCount);
    if (cli) assert(forced.ok && forced.value.copilotClient === 'cli', JSON.stringify(forced));
    else assert(!forced.ok && forced.notSent && /CLI is unavailable/.test(forced.detail));
    if (cold) assert(!existsSync(launchLog));
    if (cli && !cold && forced.ok) {
      assert(forced.value.receipt);
      let idle = false;
      for (let attempt = 0; !idle && attempt < 50; attempt++) {
        const status = await rpc<Result<WorkDetail>>('work.status', { ref: forced.value.ref, receipt: forced.value.receipt });
        idle = status.ok && status.value.status === 'done' && !!status.value.lastReply;
        if (!idle) await Bun.sleep(100);
      }
      assert(idle, 'the CLI worker must be idle before the follow-up');
      const now = Date.now();
      const db = app.db.getDatabase();
      db.prepare("INSERT INTO neo_pack_preferences (pack, scope_kind, scope_key, key, value_json, set_by, set_at) VALUES ('core', 'global', '', 'sessionReuse', ?, 'human', ?)").run(JSON.stringify('per_ask'), now);
      const asks = new NeoAskTodoRepository(db);
      const workers = new NeoTodoSessionRepository(db);
      const sessionId = 'cli-reuse-neo';
      const askId = 'cli-reuse-ask';
      asks.openMatter({ id: askId, projectId: null, sessionId, originMessageId: null, title: 'Reuse CLI worker', request: 'Run the fixture', createdAt: now });
      for (const id of ['cli-reuse-first', 'cli-reuse-next']) {
        asks.addTodo(id, askId, { title: id, doneWhen: 'Settled', check: null, instruction: id, named: null }, now);
      }
      workers.bind('cli-reuse-first', forced.value.ref, now);
      asks.updateTodo(asks.getTodo('cli-reuse-first')!, { state: 'done', finishedAt: now }, now);
      const outcome = await invokeOperation(app.sessionManager.getOperationRegistry(), 'work.start', {
        adapter, title: 'Continue CLI', message: 'settled', place: forced.value.place, todoId: 'cli-reuse-next',
        model: 'synthetic-effort-model', effort: 'medium',
      }, { source: 'internal', role: 'neo', sessionId });
      assert(outcome.kind === 'completed', JSON.stringify(outcome));
      const reused = outcome.value as Result<WorkStarted>;
      assert(reused.ok && reused.value.reused && reused.value.ref.id === forced.value.ref.id, JSON.stringify(reused));
      assert.equal(peer.messages.length, messageCount);
      console.log('PASS Auto preserved the prior CLI worker while Desktop was available.');
    }
    const verifyCompaction = async (work: WorkStarted) => {
      const sync = app.jobQueue.enqueue({
        queue: 'work.sessions.sync.adapter', payload: { adapter }, runAt: Date.now(),
      });
      for (let attempt = 0; app.jobQueue.getJob(sync.id)?.status !== 'completed' && attempt < 100; attempt++)
        await Bun.sleep(50);
      assert.equal(app.jobQueue.getJob(sync.id)?.status, 'completed');
      const delivered = queueNextTodo(app.db.getDatabase(), work, 'fixture-neo');
      for (let attempt = 0; !delivered() && attempt < 240; attempt++) await Bun.sleep(50);
      assert(delivered(), JSON.stringify(new NeoAskTodoRepository(app.db.getDatabase()).getTodo('compact-next')));
      assert.equal(peer.messages.filter(message => message === 'execute_session_command').length, 1);
      if (compaction === 'applied')
        assert.match(readFileSync(join(home, '.copilot/session-state', work.ref.id, 'events.jsonl'), 'utf8'), /session\.compaction_complete/);
      app.db.getDatabase().prepare("UPDATE neo_todos SET state = 'done', finished_at = ? WHERE id = 'compact-next'").run(Date.now());
      console.log(`PASS Desktop compaction ${compaction} ran once before the next todo was sent.`);
    };
    await verifyCopilotDesktopControl(
      rpc, run, peer, cli && !cold ? 'auto' : 'desktop',
      cold || startupModes.includes(mode) ? undefined : verifyCompaction,
      mode === 'control-manual' ? 'default' : undefined,
      cold ? peer.withdrawAdvertisement : undefined
    );
    if (cold) {
      assert.equal(readFileSync(launchLog, 'utf8'), 'launch\nlaunch\n');
      console.log('PASS Copilot Desktop started in the background once for start and once for archive.');
    }
  } else {
  const query = { adapters: [adapter], localOnly: true };
  const found = await rpc<z.infer<typeof FindWorkResultSchema>>('work.find', query);
  assert.deepEqual(found.unreachable, []);
  const matches = found.places.flatMap((place) => place.work).filter((work) => work.ref.id === copilotSession);
  assert.equal(matches.length, 1);
  const [session] = matches;
  assert.equal(session.title, desktop ? 'Desktop title' : 'Synthetic sum task');
  if (mode === 'cli-failure') {
    assert.match(session.watchHint ?? '', /External Copilot discovery unavailable/);
    const missed = await rpc<z.infer<typeof FindWorkResultSchema>>('work.find', {
      ...query, text: 'No matching session',
    });
    assert.match(missed.unreachable[0]?.reason ?? '', /Synthetic listing failure/);
  }
  if (desktop) {
    assert.equal(session.link, 'ghapp://sessions/desktop-workspace');
    const journal = join(home, '.copilot/session-state', session.ref.id, 'events.jsonl');
    const readStatus = () => rpc<Result<WorkDetail>>('work.status', { ref: session.ref });
    const status = slowJournal
      ? await observeSlowFile(run, journal, 'lstat', readStatus)
      : slowCatalog
        ? await observeSlowFile(run, state, 'access', readStatus)
        : await readStatus();
    assert(status.ok && status.value.status === 'done');
    const readHistory = () => rpc<Result<{ turns: { text: string }[]; nextCursor: object }>>(
      'work.read', { sessionId: session.ref.id, before: 0, after: 0 }
    );
    const latest = slowHistory ? await observeSlowFile(run, journal, 'open', readHistory) : await readHistory();
    assert(latest.ok && latest.value.turns[0].text === 'Reply' && latest.value.nextCursor);
    const marker = await rpc<Result<{ turns: { messageId: string }[] }>>('work.read', {
      sessionId: session.ref.id, input: { adapter, marker: 'MARKER' },
    });
    assert(marker.ok && marker.value.turns[0].messageId === 'user:one');
    const turns = await rpc<Result<{ turns: WorkTurnFact[] }>>('work.turns', { ref: session.ref, limit: 1 });
    assert(turns.ok && turns.value.turns[0].id === 'one' && turns.value.turns[0].complete);
    if (mode === 'desktop') {
      const older = turns.value.turns[0];
      const next = await rpc<Result<{ turns: WorkTurnFact[] }>>('work.turns', {
        ref: session.ref, cursor: older.cursor, limit: 1,
      });
      assert(next.ok, JSON.stringify(next));
      assert.equal(next.value.turns[0]?.id, 'zero');
      assert.equal(next.value.turns[0].endedAt, older.endedAt);
      const events = [
        { type: 'user.message', data: { messageId: 'new', interactionId: 'next', content: 'New input' } },
        { type: 'assistant.message', data: { messageId: 'new-reply', interactionId: 'next', content: 'New reply' } },
        { type: 'session.idle', data: {} },
      ];
      appendFileSync(join(home, '.copilot/session-state', copilotSession, 'events.jsonl'),
        ' '.repeat(270_000) + '\n' + events.map((event, i) =>
          JSON.stringify({ ...event, timestamp: `2026-11-19T15:00:0${i + 3}Z` })).join('\n') + '\n');
      const resumed = await rpc<Result<{ turns: WorkTurnFact[] }>>('work.turns', {
        ref: session.ref, cursor: next.value.turns[0].cursor,
      });
      assert(resumed.ok, JSON.stringify(resumed));
      assert.deepEqual(resumed.value.turns.map((turn) => turn.id), ['new']);
      assert.equal(resumed.value.turns[0].endedAt, older.endedAt);
      const caughtUp = await rpc<Result<{ turns: WorkTurnFact[] }>>('work.turns', {
        ref: session.ref, cursor: resumed.value.turns[0].cursor,
      });
      assert(caughtUp.ok && caughtUp.value.turns.length === 0);
    }
    const refused = await rpc<Result<unknown>>('work.send', { ref: session.ref, message: 'No delivery' });
    assert(!refused.ok && refused.reason === 'unsupported');
    assert.deepEqual(readFileSync(state), before);
  }
  if (mode === 'desktop') {
    const db = new Database(state);
    try {
      db.exec('BEGIN EXCLUSIVE');
      const [afterLock] = await Promise.all([
        rpc<z.infer<typeof FindWorkResultSchema>>('work.find', query),
        new Promise<void>((resolve) => setTimeout(resolve, 500)).then(() => db.exec('COMMIT')),
      ]);
      assert.deepEqual(afterLock.unreachable, []);
      assert(afterLock.places.some((place) => place.work.some((work) => work.ref.id === copilotSession)));
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      db.close();
    }
    rmSync(`${state}-wal`, { force: true });
    rmSync(`${state}-shm`, { force: true });
    const original = readFileSync(state);
    chmodSync(dirname(state), 0o555);
    try {
      const wal = await rpc<z.infer<typeof FindWorkResultSchema>>('work.find', query);
      assert.deepEqual(wal.unreachable, []);
      assert(wal.places.some((place) => place.work.some((work) => work.ref.id === copilotSession)));
      assert.deepEqual(readFileSync(state), original);
    } finally {
      chmodSync(dirname(state), 0o700);
    }
  }
  if (cli) {
    const folder = join(run, 'workspace');
    mkdirSync(folder);
    const request = {
      adapter,
      place: { machine: hostname(), folder, name: 'Fixture' },
      title: 'Fixture',
      model: 'synthetic-effort-model',
      effort: 'medium',
      message: 'hold',
    };
    const desktopOnly = await rpc<Result<WorkStarted>>('work.start', { ...request, copilotClient: 'desktop' });
    assert(!desktopOnly.ok && desktopOnly.notSent && /Copilot Desktop is unavailable/.test(desktopOnly.detail), JSON.stringify(desktopOnly));
    assert(!existsSync(join(folder, 'calls.jsonl')));
    const effort = { ...request, model: 'synthetic-effort-model', effort: 'high' };
    const start = await rpc<Result<WorkStarted>>('work.start', mode === 'cli' ? effort : request);
    assert(start.ok, JSON.stringify(start));
    assert.equal(start.value.copilotClient, 'cli');
    const { ref } = start.value;
    if (mode === 'cli') {
      assert.equal(start.value.model, effort.model);
      assert.equal(start.value.effort, effort.effort);
      const status = await rpc<Result<WorkDetail>>('work.status', { ref });
      assert(status.ok && status.value.effort === effort.effort);
      const before = readFileSync(join(folder, 'calls.jsonl'), 'utf8');
      const unsupported = await rpc<Result<WorkStarted>>('work.start', { ...effort, effort: 'low' });
      assert(!unsupported.ok && unsupported.reason === 'unsupported_effort');
      const rejected = readFileSync(join(folder, 'calls.jsonl'), 'utf8').slice(before.length);
      assert(!/session\.(create|send)/.test(rejected));
      const mismatch = join(folder, 'copilot-effort-mismatch');
      writeFileSync(mismatch, '');
      try {
        const refused = await rpc<Result<WorkStarted>>('work.start', effort);
        assert(!refused.ok && /did not confirm effort/.test(refused.detail ?? ''));
        const traffic = readFileSync(join(folder, 'calls.jsonl'), 'utf8').slice(before.length);
        assert(traffic.includes('session.model.getCurrent') && !traffic.includes('session.send'));
      } finally {
        unlinkSync(mismatch);
      }
      console.log('PASS CLI confirmed high reasoning effort and declined unsupported or unconfirmed settings before sending.');
    }
    const steered = await rpc<Result<WorkDelivery>>('work.send', { ref, message: 'Adjust focus', mode: 'steer' });
    assert(steered.ok && steered.value.receipt && !steered.value.steeredIntoTurnId, JSON.stringify(steered));
    const observed = await rpc<Result<WorkDetail>>('work.status', { ref, receipt: steered.value.receipt });
    assert(observed.ok && observed.value.inputEvidence?.state === 'observed', JSON.stringify(observed));
    const send = await rpc<Result<WorkDelivery>>('work.send', { ref, message: 'queued', mode: 'queue' });
    assert(send.ok, JSON.stringify(send));
    const traffic = readFileSync(join(folder, 'calls.jsonl'), 'utf8').trim().split('\n')
      .map(line => JSON.parse(line)).filter(call => call.method === 'session.send');
    assert.deepEqual(traffic.map(call => call.params.mode), ['enqueue', 'immediate', 'enqueue']);
    const stop = await rpc<Result<{ stopped: boolean }>>('work.stop', { ref });
    assert(stop.ok && stop.value.stopped, JSON.stringify(stop));
    const turns = await rpc<Result<{ turns: WorkTurnFact[] }>>('work.turns', { ref });
    assert(turns.ok && turns.value.turns.some((turn) => turn.ended === 'stopped'));
    if (desktop) assert.deepEqual(readFileSync(state), before);
  }
  if (desktop && mode !== 'cli-failure') {
    const db = new Database(state);
    try {
      if (cli) {
        db.exec(`
          INSERT INTO sessions VALUES ('untitled', '', '2026-11-19T15:00:02Z', 0, 0, NULL, 'local', 0);
          INSERT INTO workspaces VALUES ('untitled-workspace', 'untitled', 'p', NULL, NULL,
            NULL, NULL, 'local', 'folder');
        `);
        const untitled = await rpc<z.infer<typeof FindWorkResultSchema>>('work.find', {
          ...query, text: 'Untitled session',
        });
        assert.deepEqual(untitled.unreachable, []);
        assert(untitled.places.some((place) =>
          place.work.some((work) => work.ref.id === 'untitled' && work.title === 'Untitled session')));
      }
      db.exec('ALTER TABLE sessions RENAME TO changed_sessions');
    } finally {
      db.close();
    }
    const drift = await rpc<z.infer<typeof FindWorkResultSchema>>('work.find', query);
    const missing = 'unknown-desktop-session';
    const history = await rpc<Result<unknown>>('work.read', { sessionId: missing });
    assert(!history.ok && history.reason === 'not_found');
    const input = await rpc<Result<unknown>>('work.read', {
      sessionId: missing, input: { adapter, marker: 'MARKER' },
    });
    assert(!input.ok && input.reason === 'not_found');
    if (cli) {
      const visible = drift.places.flatMap((place) => place.work);
      const external = visible.find((work) => work.ref.id === copilotSession);
      assert.equal(external?.title, 'Synthetic sum task');
      assert(visible.every((work) => work.watchHint?.includes('Copilot Desktop discovery unavailable')));
      const missed = await rpc<z.infer<typeof FindWorkResultSchema>>('work.find', {
        ...query, text: 'No matching session',
      });
      assert.match(missed.unreachable[0]?.reason ?? '', /^Unsupported Copilot Desktop state schema:/);
    } else {
      assert.equal(drift.places.length, 0);
      assert.match(drift.unreachable[0]?.reason ?? '', /^Unsupported Copilot Desktop state schema:/);
    }
  }
  }
  assert.equal(listed[0].steerBehavior, cli || peer ? 'best_effort' : undefined);
  const guidance = await rpc<{ description: string }>('operations.describe', { name: 'work.send' });
  assert.match(guidance.description, /best-effort immediate input that may start a later turn/);
} finally {
  clearInterval(advertiseAfterLaunch);
  socket?.close();
  await app.cleanup();
  await peer?.close();
}
console.log(`PASS Copilot ${mode}: ${calls} RPC calls`);
