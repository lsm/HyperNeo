import { registerBuiltInProvider, initializeProviders } from '../../../packages/daemon/src/lib/providers/factory.ts';
import { QueryOptionsBuilder } from '../../../packages/daemon/src/lib/agent/query-options-builder.ts';
import { installClaudeNativeWrites } from '../../../packages/daemon/src/lib/drivers/claude-native-writes.ts';
import { createHyperneoAdapter } from '../../../packages/daemon/src/lib/drivers/hyperneo-adapter.ts';
import { createWorkVerbOperations } from '../../../packages/daemon/src/lib/drivers/work-operations.ts';
import { resumeWorkerSandbox } from '../../../packages/daemon/src/lib/drivers/worker-sandbox.ts';
import { workerOpeningMessage } from '../../../packages/daemon/src/lib/drivers/start-folder.ts';
import { execFileSync } from 'node:child_process';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { tryOutputRemoval } from '../../../packages/daemon/src/lib/work-cleanup/output-lease.ts';
import { releaseNeoTodoWorkers } from '../../../packages/daemon/src/lib/neo/todo-release.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { workerWorkLocations } from '../../../packages/daemon/src/lib/work-locations.ts';
import { hostname } from 'node:os';
import { closeSync, readdirSync, openSync, renameSync, symlinkSync } from 'node:fs';
import { prepareWorkerSandbox, workerSandboxPaths } from '../../../packages/daemon/src/lib/drivers/worker-sandbox.ts';
import { workStartedSessionWrites } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import * as workPlacement from '../../../packages/daemon/src/lib/drivers/work-placement.ts';
import { spyOn } from 'bun:test';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
const evidence: Record<string, unknown> = {};

const config = () => getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') });
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let ws: WebSocket | undefined;
async function rpc(method: string, data: unknown) {
  ws = createLocalSocket(`ws://127.0.0.1:${app!.server.port}/ws`);
  await new Promise<void>((done, fail) => {
    ws!.onopen = () => done();
    ws!.onerror = () => fail(new Error('connection failed'));
  });
  const reply = await new Promise<Record<string, unknown>>((done, fail) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => fail(new Error(`${method} timed out`)), 30000);
    ws!.onmessage = (event) => {
      const response = JSON.parse(String(event.data));
      if (response.id !== id && response.requestId !== id) return;
      clearTimeout(timer);
      done(response);
    };
    ws!.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method, data, timestamp: new Date().toISOString(), version: '1.0.0' }));
  });
  ws.close();
  ws = undefined;
  return reply;
}

try {
  app = await createDaemonApp({ config: config(), verbose: false });
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);

  const now = new Date().toISOString();
  const managed = join(run, 'managed');
  mkdirSync(join(managed, '.git'), { recursive: true });
  const { HYPERNEO_BUILDS: builds, TMPDIR: scratch } = await prepareWorkerSandbox(managed);
  const output = join(builds, 'compiled.o');
  writeFileSync(output, 'object');
  writeFileSync(join(scratch, 'compiled.pcm'), 'module');
  for (const id of ['first', 'second']) {
    await app.db.createSession({
      id, title: id, workspacePath: managed, createdAt: now, lastActiveAt: now,
      status: 'active', config: { queryMode: 'manual' },
      metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
    });
    await app.db.gateway.call(workStartedSessionWrites, 'recordStarted', { adapter: 'hyperneo', id }, managed, {
      startedBy: 'fixture', machine: hostname(), folder: managed, harness: 'hyperneo',
    });
  }
  let target = 'first';
  const driver = createHyperneoAdapter({
    db: () => app!.db.getDatabase(), machine: hostname(), homeDir: run,
    folderExists: existsSync, sessions: { create: async () => target, model: () => 'proof', effort: () => 'medium', resolveModel: async () => ({id:'proof',provider:'fixture'}), announce: () => {} },
    handoff: async () => {
      if (target === 'rejected') return { kind: 'rejected', reason: 'closed' };
      const row = app!.db.getDatabase().prepare("SELECT todo_id FROM work_started_sessions WHERE id = 'first'").get();
      evidence.firstTurn = row;
      return { kind: 'enqueued', id: 'synthetic' };
    },
  });
  const start = createWorkVerbOperations({
    adapters: () => [driver], daemonName: 'fixture', remote: { list: () => [] },
    recordStarted: (...args) => app!.db.gateway.call(workStartedSessionWrites, 'recordStarted', ...args),
  }).find(op => op.name === 'work.start')!;
  const started = await start.execute({ adapter: 'hyperneo', todoId: 'early', provider: 'fixture', model: 'proof', effort: 'medium', title: 'First', message: 'Start',
    place: { machine: hostname(), folder: managed, name: 'Shared' } }, { source: 'rpc', principal: 'local' });
  assert(started.ok, JSON.stringify(started));
  app.db.getDatabase().exec("UPDATE work_started_sessions SET todo_id = NULL WHERE id = 'first'");
  const archiveOwner = async (sessionId: string) => {
    const reply = await rpc('session.archive', { sessionId, confirmed: true });
    assert(!reply.error, JSON.stringify(reply));
  };
  await archiveOwner('first');
  assert(existsSync(output) && existsSync(scratch));
  const raw = app.db.getDatabase();
  const todos = new NeoAskTodoRepository(raw);
  const sessions = new NeoTodoSessionRepository(raw);
  const ask = todos.openMatter({ id: 'outputs', sessionId: `neo:${crypto.randomUUID()}`, projectId: null, originMessageId: null,
    title: 'Outputs', request: 'Outputs', createdAt: Date.now() });
  const todo = todos.addTodo('output-owner', ask.id, { title: 'Build', doneWhen: 'Done', instruction: null, named: null, check: null }, Date.now());
  sessions.create(todo.id, { verb: 'start', adapter: 'hyperneo' });
  raw.prepare('UPDATE neo_todo_sessions SET ref = ? WHERE todo_id = ?').run(JSON.stringify({ adapter: 'hyperneo', id: 'second' }), todo.id);
  todos.updateTodo(todo, { state: 'done', finishedAt: Date.now() }, Date.now());
  const registry = app.sessionManager.getOperationRegistry();
  const fd = openSync(output, 'r');
  try {
    await releaseNeoTodoWorkers(sessions, (actor, name, input) => invokeOperation(registry, name, input, actor),
      (message, error) => console.log(message, error));
    assert.equal(app.db.getSession('second')?.status, 'archived', JSON.stringify(raw.prepare('SELECT key,value_json FROM pack_facts WHERE todo_id = ?').all(todo.id)));
    assert(existsSync(output));
    assert(!existsSync(scratch), 'last archive left idle worker scratch');
  } finally {
    closeSync(fd);
  }
  writeFileSync(join(builds, 'Example.swiftmodule'), 'module');
  writeFileSync(join(builds, 'Example.swiftsourceinfo'), 'info');
  const backup = join(builds, 'source.swift.keep');
  writeFileSync(backup, 'draft');
  const sweep = async () => {
    const reply = await rpc('operation.invoke', { name: 'work.cleanup.sweep', input: {} });
    assert(!reply.error, JSON.stringify(reply));
    return reply;
  };
  await sweep();
  assert.equal(readFileSync(backup, 'utf8'), 'draft');
  renameSync(backup, join(managed, 'draft'));
  const gateway = app.db.gateway;
  const call = gateway.call.bind(gateway);
  let lateFd: number | undefined;
  let edited = false;
  let reopeningProtected = false;
  gateway.call = async (...args) => {
    const result = await call(...args);
    if (args[1] === 'finishedOutputs' && args[3] === builds && !edited) {
      edited = true;
      writeFileSync(output, 'changed in place');
    }
    return result;
  };
  await sweep();
  const editKept = edited && existsSync(output) && readFileSync(output, 'utf8') === 'changed in place';
  gateway.call = async (...args) => {
    const result = await call(...args);
    if (args[1] === 'finishedOutputs' && args[3] === builds && lateFd === undefined)
      lateFd = openSync(output, 'r+');
    if (args[1] === 'exclusiveWorkspace' && args[2] === 'first') {
      const release = tryOutputRemoval();
      reopeningProtected = !release;
      release?.();
    }
    return result;
  };
  await sweep();
  assert(lateFd !== undefined && existsSync(output), 'late writer lost its file');
  closeSync(lateFd);
  await rpc('session.unarchive', { sessionId: 'first' });
  gateway.call = call;
  assert.equal(app.db.getSession('first')?.status, 'active');
  await sweep();
  assert.deepEqual({ editKept, reopeningProtected, liveKept: existsSync(output) },
    { editKept: true, reopeningProtected: true, liveKept: true });
  evidence.races = { lateOpenKept: true, editKept, reopeningProtected, liveKept: true };
  await archiveOwner('first');
  await sweep();
  const swiftRemoved = !existsSync(builds) && existsSync(managed);
  await prepareWorkerSandbox(managed);
  const job = join(builds, 'compile');
  const cache = 'node-compile-cache';
  const script = join(run, 'hello.js');
  writeFileSync(script, 'console.log(7)');
  const retained = ['evidence', 'fixtures', 'rollback', 'model', 'checkout', 'unknown'];
  for (const name of ['compile', ...retained, 'verify']) mkdirSync(join(builds, name));
  for (const name of ['compile', ...retained]) writeFileSync(join(builds, name, 'file.o'), name);
  mkdirSync(join(builds, 'checkout/.git'));
  writeFileSync(join(builds, 'unknown/note'), 'keep');
  const imitation = join(builds, 'unknown', cache, 'v1.0.0-arm64-abcdef12-1000', '12345678');
  mkdirSync(join(imitation, '..'), { recursive: true });
  writeFileSync(imitation, 'notes');
  writeFileSync(join(builds, 'verify/result.md'), 'proof');
  for (const parent of [scratch, join(builds, 'verify')]) {
    execFileSync(process.execPath, [script], { env: { ...process.env, NODE_COMPILE_CACHE: join(parent, cache) } });
    assert(existsSync(join(parent, cache)));
  }
  const codex = join(run, 'home/.codex');
  mkdirSync(codex, { recursive: true });
  const state = new Database(join(codex, 'state_5.sqlite'));
  state.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, updated_at_ms INTEGER);
    CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT);
    CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT, first_user_message TEXT,
      cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT)`);
  const rollout = join(run, 'synthetic.jsonl');
  writeFileSync(rollout, '');
  state.prepare("INSERT INTO threads VALUES ('peer','','','',?,'vscode',0,1,?)").run(job, rollout);
  const reopenDuringRemoval = async (root: string, target: string) => {
    let reopened = false;
    gateway.call = async (...args) => {
      const result = await call(...args);
      if (args[1] === 'finishedOutputs' && args[3] === root && !existsSync(target) && !reopened) {
        state.prepare("UPDATE threads SET archived = 0, cwd = ? WHERE id = 'peer'").run(target);
        reopened = true;
      }
      return result;
    };
    try {
      await sweep();
      return reopened && existsSync(target);
    } finally {
      gateway.call = call;
      state.exec('UPDATE threads SET archived = 1');
    }
  };
  const scratchRestored = await reopenDuringRemoval(scratch, scratch);
  const occupiedKept = existsSync(job);
  const busy = openSync(join(job, 'file.o'), 'r');
  try {
    await sweep();
    assert(existsSync(job));
  } finally {
    closeSync(busy);
  }
  const jobRestored = await reopenDuringRemoval(builds, job);
  evidence.reopening = { scratchRestored, jobRestored };
  assert.deepEqual(evidence.reopening, { scratchRestored: true, jobRestored: true });
  assert.equal(readFileSync(join(job, 'file.o'), 'utf8'), 'compile');
  await sweep();
  const mixedClaim = join(run, 'data/work/output-owners', basename(builds) + '.builds');
  for (const name of retained) assert.equal(readFileSync(join(builds, name, 'file.o'), 'utf8'), name);
  assert.equal(readFileSync(join(builds, 'verify/result.md'), 'utf8'), 'proof');
  assert.equal(readFileSync(imitation, 'utf8'), 'notes');
  evidence.mixed = { occupiedKept, jobRemoved: !existsSync(job), scratchRemoved: !existsSync(scratch),
    cacheRemoved: !existsSync(join(builds, 'verify', cache)), receiptKept: existsSync(mixedClaim), retained };
  assert.deepEqual(evidence.mixed, { occupiedKept: true, jobRemoved: true, scratchRemoved: true,
    cacheRemoved: true, receiptKept: true, retained });
  const shared = join(run, 'shared');
  mkdirSync(shared);
  const startJob = async (id: string) => {
    const task = todos.addTodo(id, ask.id, { title: id, doneWhen: 'Done', instruction: null, named: null, check: null }, Date.now());
    const opening = await workerOpeningMessage({
      todoId: task.id, title: id, message: id, place: { machine: hostname(), folder: shared, name: 'Shared' },
    }, shared);
    const paths = [/^- Build output: (.+) \(HYPERNEO_BUILDS\)$/m, /^- Scratch: (.+)$/m].map(pattern => {
      const path = opening.match(pattern)?.[1];
      assert(path && existsSync(path));
      writeFileSync(join(path, 'file.o'), id);
      return path;
    });
    const ref = { adapter: 'codex-desktop', id };
    await gateway.call(workStartedSessionWrites, 'recordStarted', ref, shared, {
      startedBy: 'fixture', machine: hostname(), folder: shared, harness: ref.adapter, todoId: id,
    });
    return { task, paths, ref };
  };
  const done = await startJob('finished-job');
  const active = await startJob('peer');
  const distinct = new Set([...done.paths, ...active.paths]).size;
  evidence.sharedJobs = { distinct };
  assert.equal(distinct, 4, 'two jobs shared output folders');
  todos.updateTodo(done.task, { state: 'done', finishedAt: Date.now() }, Date.now());
  await gateway.call(workStartedSessionWrites, 'recordArchived', done.ref, 'fixture');
  state.prepare("UPDATE threads SET archived = 0, cwd = ? WHERE id = 'peer'").run(shared);
  state.prepare("INSERT INTO threads VALUES ('finished-job','','','',?,'vscode',0,2,?)").run(shared, rollout);
  await sweep();
  assert(done.paths.every(existsSync), 'reopened owner lost output');
  state.exec("UPDATE threads SET archived = 1 WHERE id = 'finished-job'");
  const held = openSync(join(done.paths[0], 'file.o'), 'r');
  try {
    await sweep();
    assert(existsSync(done.paths[0]) && !existsSync(done.paths[1]));
  } finally {
    closeSync(held);
  }
  await sweep();
  assert(!done.paths.some(existsSync));
  for (const path of active.paths) assert.equal(readFileSync(join(path, 'file.o'), 'utf8'), 'peer');
  evidence.sharedJobs = { distinct, reopenedKept: true, occupiedKept: true, removed: 2, liveKept: 2 };

  const bunJob = await startJob('bun-cache');
  const bunSandbox = workerSandboxPaths(shared, bunJob.task.id);
  const sample = join(run, 'sample.ts');
  writeFileSync(sample, Array.from({ length: 5000 }, (_, i) => `export const x${i} = ${i};`).join('\n'));
  const compile = (home: string, xdg?: string) => {
    mkdirSync(home, { recursive: true });
    execFileSync(process.execPath, [sample], {
      env: { NODE_ENV: 'test', HOME: home, TMPDIR: bunSandbox.TMPDIR, BUN_INSTALL_CACHE_DIR: bunSandbox.BUN_INSTALL_CACHE_DIR, ...(xdg ? { XDG_CACHE_HOME: xdg } : {}) },
    });
  };
  const home = join(bunJob.paths[1], 'run/home');
  compile(home, bunSandbox.XDG_CACHE_HOME);
  const xdgCache = join(bunSandbox.XDG_CACHE_HOME, 'bun/@t@');
  const pile = readdirSync(xdgCache).find(name => name.endsWith('.pile'));
  assert(pile);
  const xdgPile = join(xdgCache, pile);
  const cachePath = 'run/home/Library/Caches/bun/@t@';
  const bunCache = join(bunJob.paths[1], cachePath);
  const cached = join(bunCache, pile);
  const rootPile = join(bunJob.paths[1], 'Library/Caches/bun/@t@', pile);
  if (process.platform === 'darwin') {
    compile(home);
    compile(bunJob.paths[1]);
  } else {
    for (const path of [cached, rootPile]) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, readFileSync(xdgPile));
    }
  }
  const piles = [xdgPile, cached, rootPile];
  const peerCache = join(active.paths[1], cachePath, pile);
  mkdirSync(dirname(peerCache), { recursive: true });
  writeFileSync(peerCache, readFileSync(cached));
  const renamed = join(bunCache, '0000000000000000.pile');
  const truncated = join(bunCache, '1111111111111111.pile');
  const misplaced = join(bunJob.paths[1], pile);
  writeFileSync(renamed, readFileSync(cached));
  writeFileSync(truncated, 'draft');
  writeFileSync(misplaced, readFileSync(cached));
  todos.updateTodo(bunJob.task, { state: 'done', finishedAt: Date.now() }, Date.now());
  await sweep();
  assert(piles.every(existsSync));
  await gateway.call(workStartedSessionWrites, 'recordArchived', bunJob.ref, 'fixture');
  await sweep();
  assert(!piles.some(existsSync));
  assert([peerCache, renamed, truncated, misplaced].every(existsSync));

  const native = await startJob('native-build');
  const [nativeBuilds] = native.paths;
  const unreceipted = join(dirname(nativeBuilds), 'unreceipted');
  mkdirSync(unreceipted);
  writeFileSync(join(unreceipted, 'kept.o'), 'unowned');
  const derived = 'verify/before/dd';
  const intermediates = `${derived}/Build/Intermediates.noindex`;
  const resources = 'android/app/build/intermediates/merged_res';
  const generated = [
    'bun-install-cache/source-map@1.0.0@@@1/package.json',
    'bun-install-cache/source-map@1.0.0@@@1/src/source-map.js',
    'bun-install-cache/@model/example@2.0.0@@registry@@@1/package.json',
    'bun-install-cache/0123456789abcdef.npm',
    `${derived}/SDKExplicitPrecompiledModules/SDK.pcm`,
    `${derived}/ModuleCache.noindex/hash/SDK.pcm`,
    `${derived}/ModuleCache.noindex/hash/modules.timestamp`,
    `${derived}/ModuleCache.noindex/.timestamp`,
    `${derived}/SDKStatCaches.noindex/SDK.sdkstatcache`,
    `${intermediates}/target/Objects-normal/arm64/Example.o`,
    `${intermediates}/target/Objects-normal/arm64/Example.d`,
    `${intermediates}/target/Objects-normal/arm64/Example.dia`,
    `${intermediates}/target/Objects-normal/arm64/Example.swiftdeps`,
    `${resources}/debug/mergeDebugResources/drawable_icon.xml.flat`,
  ];
  const protectedFiles = [
    'bun-install-cache/evidence/report.md',
    'bun-install-cache/@model/notes.md',
    'verify/bun-install-cache/example@1.0.0@@@1/package.json',
    `${derived}/ModuleCache.noindex/hash/readme.txt`,
    `${intermediates}/target/Objects-normal/arm64/Example.swift`,
    `${intermediates}/target/build.db`,
    `${intermediates}/target/manifest.json`,
    `${intermediates}/target/Package.resolved`,
    `${intermediates}/target/build.log`,
    `${intermediates}/target/evidence/capture.o`,
    `${intermediates}/target/Result.xcresult/attachment.o`,
    `${intermediates}/target/Release.xcarchive/archive.o`,
    `${intermediates}/target/Example.app/compiled.o`,
    `${resources}/debug/release.apk`,
    `${resources}/debug/notes.txt`,
    'android/app/src/main/drawable_icon.xml.flat',
    'verify/before/.timestamp',
    'verify/repo/.git/index',
    'verify/repo/dd/SDKStatCaches.noindex/SDK.sdkstatcache',
    'verify/Result.xcresult/dd/ModuleCache.noindex/SDK.pcm',
  ];
  const populate = (root: string, names: string[]) => {
    for (const name of names) {
      const path = join(root, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, name);
    }
  };
  populate(nativeBuilds, [...generated, ...protectedFiles]);
  populate(active.paths[0], generated);
  const outside = join(run, 'retained-cache');
  populate(outside, ['SDK.pcm']);
  const symlink = join(nativeBuilds, derived, 'ModuleCache.noindex', 'linked');
  symlinkSync(outside, symlink, 'dir');
  const nativeClaim = join(run, 'data/work/output-owners', basename(nativeBuilds) + '.builds');
  assert(existsSync(nativeClaim));
  todos.updateTodo(native.task, { state: 'done', finishedAt: Date.now() }, Date.now());
  await gateway.call(workStartedSessionWrites, 'recordArchived', native.ref, 'fixture');
  const nativeFd = openSync(join(nativeBuilds, generated[0]), 'r');
  try {
    await sweep();
    assert(generated.every(name => existsSync(join(nativeBuilds, name))));
  } finally {
    closeSync(nativeFd);
  }
  const originalFolderInUse = workPlacement.folderInUse;
  let skippedCandidate = false;
  const skipCheck = spyOn(workPlacement, 'folderInUse').mockImplementation(async (path, includeOpenFiles) => {
    if (!skippedCandidate && path.startsWith(join(dirname(nativeBuilds), '.' + basename(nativeBuilds) + '-'))) {
      skippedCandidate = true;
      return true;
    }
    return originalFolderInUse(path, includeOpenFiles);
  });
  let skippedSweep: Record<string, unknown>;
  try {
    skippedSweep = await sweep();
  } finally {
    skipCheck.mockRestore();
  }
  const skippedGroups = (skippedSweep.data as { outputs: Record<string, { directory: string; files: number; bytes: number }[]> }).outputs;
  const skippedRemoved = generated.filter(name => !existsSync(join(nativeBuilds, name)));
  assert(skippedCandidate && skippedRemoved.length > 0 && skippedRemoved.length < generated.length);
  assert.deepEqual(skippedGroups.partially_removed_changed_or_in_use?.find(({ directory }) => directory === nativeBuilds), {
    directory: nativeBuilds, files: skippedRemoved.length,
    bytes: skippedRemoved.reduce((sum, name) => sum + Buffer.byteLength(name), 0),
  });
  evidence.skippedSweep = skippedSweep;
  const laterCandidates = ['partial-one/file.o', 'partial-two/file.o'];
  populate(nativeBuilds, laterCandidates);
  populate(active.paths[0], laterCandidates);
  generated.push(...laterCandidates);
  let openedDuringSweep: number | undefined;
  const folderCheck = spyOn(workPlacement, 'folderInUse').mockImplementation(async (path, includeOpenFiles) => {
    const remaining = generated.find(name => existsSync(join(nativeBuilds, name)));
    if (path === nativeBuilds && openedDuringSweep === undefined && remaining &&
      generated.some(name => !skippedRemoved.includes(name) && !existsSync(join(nativeBuilds, name)))) {
      openedDuringSweep = openSync(join(nativeBuilds, remaining), 'r');
      return true;
    }
    return originalFolderInUse(path, includeOpenFiles);
  });
  let partialSweep: Record<string, unknown>;
  try {
    partialSweep = await sweep();
  } finally {
    folderCheck.mockRestore();
    if (openedDuringSweep !== undefined) closeSync(openedDuringSweep);
  }
  const partialGroups = (partialSweep.data as { outputs: Record<string, { directory: string; files: number; bytes: number }[]> }).outputs;
  evidence.partialSweep = partialSweep;
  const partial = partialGroups.partially_removed_in_use?.find(({ directory }) => directory === nativeBuilds);
  const removedEarly = generated.filter(name => !skippedRemoved.includes(name) && !existsSync(join(nativeBuilds, name)));
  assert(openedDuringSweep !== undefined && removedEarly.length > 0 && removedEarly.length < generated.length);
  assert.deepEqual(partial, { directory: nativeBuilds, files: removedEarly.length,
    bytes: removedEarly.reduce((sum, name) => sum + Buffer.byteLength(name), 0) });
  const nativeSweep = await sweep();
  evidence.nativeSweep = nativeSweep;
  const unchanged = (root: string, names: string[]) =>
    names.filter(name => readFileSync(join(root, name), 'utf8') === name).length;
  evidence.native = {
    removed: generated.filter(name => !existsSync(join(nativeBuilds, name))).length,
    protected: unchanged(nativeBuilds, protectedFiles),
    live: unchanged(active.paths[0], generated),
    linkKept: readFileSync(join(symlink, 'SDK.pcm'), 'utf8') === 'SDK.pcm',
    receiptKept: existsSync(nativeClaim),
  };
  assert.deepEqual(evidence.native, {
    removed: generated.length, protected: protectedFiles.length, live: generated.length,
    linkKept: true, receiptKept: true,
  });
  assert(JSON.stringify(nativeSweep).includes(nativeBuilds), 'sweep reports the native output root');
  const groups = (nativeSweep.data as { outputs: Record<string, { directory: string; files: number; bytes: number }[]> }).outputs;
  const observedNative = groups.retained_contents.find(({ directory }) => directory === nativeBuilds);
  assert.deepEqual(observedNative, {
    directory: nativeBuilds, files: generated.length - removedEarly.length - skippedRemoved.length,
    bytes: generated.filter(name => !removedEarly.includes(name) && !skippedRemoved.includes(name)).reduce((sum, name) => sum + Buffer.byteLength(name), 0),
  });
  assert.deepEqual(groups.not_eligible.find(({ directory }) => directory === unreceipted), {
    directory: unreceipted, files: 0, bytes: 0,
  });
  assert.equal(readFileSync(join(unreceipted, 'kept.o'), 'utf8'), 'unowned');
  state.close();
  const sandbox = join(run, 'sandbox');
  mkdirSync(join(sandbox, '.git'), { recursive: true });
  const jobs = ['one', 'two'];
  const paths = new Set<string>();
  for (const id of jobs) {
    const env = await prepareWorkerSandbox(sandbox, id);
    paths.add(env.HYPERNEO_BUILDS);
    paths.add(env.TMPDIR);
  }
  evidence.sandboxPaths = paths.size;
  assert.equal(paths.size, 4);
  for (const id of jobs) {
    const resumed = await resumeWorkerSandbox(sandbox, id);
    const expected = workerWorkLocations(sandbox, id);
    assert.equal(resumed.config.shell_environment_policy.set.TMPDIR, expected.scratch);
    const access = resumed.config.permissions['hyperneo-worker'].filesystem;
    assert.equal(access[expected.builds], 'write');
    assert.equal(access[expected.scratch], 'write');
    assert.equal(access[workerWorkLocations(sandbox).builds], undefined);
  }
  assert.equal(evidence.firstTurn.todo_id, 'early');
  execFileSync('git', ['init', '-q', sandbox]);
  await installClaudeNativeWrites(sandbox, [managed], false, 'two');
  await registerBuiltInProvider(initializeProviders(), 'anthropic');
  const options = await new QueryOptionsBuilder({
    session: { ...app.db.getSession('first'), id: 'unowned', workspacePath: sandbox, config: { model: 'claude-opus-5-5', provider: 'anthropic' } },
    db: app.db,
    settingsManager: { getGlobalSettings: () => ({ settingSources: [] }), prepareSDKOptions: async () => ({}) },
  }).build();
  const prompt = JSON.stringify(options.systemPrompt);
  const expected = workerWorkLocations(sandbox, 'two');
  evidence.markerMatches = options.env?.HYPERNEO_BUILDS === expected.builds &&
    options.env?.TMPDIR === expected.scratch && prompt.includes(expected.builds) && prompt.includes(expected.scratch);
  todos.addTodo('failed', ask.id, { title: 'Rejected', doneWhen: 'Done', instruction: null, named: null, check: null }, Date.now());
  target = 'rejected';
  await app.db.createSession({
    id: target, title: target, workspacePath: sandbox, createdAt: now, lastActiveAt: now,
    status: 'active', config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  const failed = await start.execute({ adapter: 'hyperneo', todoId: 'failed', provider: 'fixture', model: 'proof', effort: 'medium', title: 'Rejected', message: 'Start', inPlace: true,
    place: { machine: hostname(), folder: sandbox, name: 'Shared' } }, { source: 'internal', principal: 'local' });
  assert(!failed.ok && JSON.stringify(failed).includes('not_delivered'), JSON.stringify(failed));
  evidence.failedStart = raw.prepare(`SELECT released_at IS NOT NULL AS released,
    (SELECT count(*) FROM neo_todo_roles WHERE id = 'rejected') AS roles
    FROM work_started_sessions WHERE id = 'rejected'`).get();
  assert.deepEqual({ markerMatches: evidence.markerMatches, failedStart: evidence.failedStart },
    { markerMatches: true, failedStart: { released: 1, roles: 0 } });
  const replaced = join(run, 'replaced');
  mkdirSync(join(replaced, '.git'), { recursive: true });
  const legacy = workerWorkLocations(replaced);
  mkdirSync(legacy.builds, { recursive: true });
  writeFileSync(join(legacy.builds, 'before.o'), 'before');
  await prepareWorkerSandbox(replaced);
  renameSync(legacy.scratch, join(run, 'old'));
  mkdirSync(legacy.scratch);
  writeFileSync(join(legacy.scratch, 'after.o'), 'after');
  await app.db.createSession({
    id: 'replacement', title: 'replacement', workspacePath: replaced, createdAt: now, lastActiveAt: now,
    status: 'active', config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  await app.db.gateway.call(workStartedSessionWrites, 'recordStarted', { adapter: 'hyperneo', id: 'replacement' }, replaced, {
    startedBy: 'fixture', machine: hostname(), folder: replaced, harness: 'hyperneo',
  });
  const claim = join(run, 'data/work/output-owners', basename(legacy.scratch) + '.scratch');
  assert(existsSync(claim));
  await archiveOwner('replacement');
  await sweep();
  assert.equal(readFileSync(join(legacy.builds, 'before.o'), 'utf8'), 'before');
  assert.equal(readFileSync(join(legacy.scratch, 'after.o'), 'utf8'), 'after');
  assert(existsSync(claim), 'replaced directory must retain its original receipt');
  renameSync(legacy.scratch, join(run, 'retained'));
  await sweep();
  assert(!existsSync(claim), 'missing output left a stale receipt');
  const pending = join(run, 'pending');
  mkdirSync(join(pending, '.git'), { recursive: true });
  const { HYPERNEO_BUILDS: pendingBuilds } = await prepareWorkerSandbox(pending);
  writeFileSync(join(pendingBuilds, 'pending.o'), 'pending');
  await app.db.createSession({
    id: 'pending', title: 'pending', workspacePath: pending, createdAt: now, lastActiveAt: now,
    status: 'archived', archivedAt: now, config: { queryMode: 'manual' },
    metadata: { messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 },
  });
  await app.db.gateway.call(workStartedSessionWrites, 'recordStarted', { adapter: 'hyperneo', id: 'pending' }, pending, {
    startedBy: 'fixture', machine: hostname(), folder: pending, harness: 'hyperneo',
  });
  await sweep();
  const incompleteKept = existsSync(join(pendingBuilds, 'pending.o'));
  const linked = join(run, 'linked');
  mkdirSync(join(linked, '.git'), { recursive: true });
  const parent = join(builds, '..');
  renameSync(parent, join(run, 'volume'));
  symlinkSync(join(run, 'volume'), parent, 'dir');
  const linkedBuilds = workerWorkLocations(linked).builds;
  const linkedStarted = await prepareWorkerSandbox(linked).then(() => prepareWorkerSandbox(linked)).then(() =>
    existsSync(linkedBuilds) && !existsSync(join(run, 'data/work/output-owners', basename(linkedBuilds) + '.builds')), () => false);
  assert.deepEqual({ swiftRemoved, incompleteKept, linkedStarted }, { swiftRemoved: true, incompleteKept: true, linkedStarted: true });
  evidence.outputs = { swiftRemoved, incompleteKept, linkedStarted, removed: 2, staleReceiptRemoved: true, preexistingKept: true, replacementKept: true, sharedKept: true, openKept: true, backupKept: true };

} finally {
  ws?.close();
  await app?.cleanup();
  writeFileSync(join(run, 'evidence/worker-output-ownership.json'), JSON.stringify(evidence, null, 2));
}
process.exit(0);
