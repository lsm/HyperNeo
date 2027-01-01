import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { Result, WorkArchived, WorkDelivery, WorkDetail, WorkRef, WorkStarted } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createDriverSession } from '../../../packages/daemon/src/lib/rpc-handlers/family-operations/drivers.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { recordWorkerStarted } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { prepareWorkerOutputs, receipt as outputReceipt } from '../../../packages/daemon/src/lib/work-cleanup/output-ownership.ts';
import { skippedDirectories, sparseRecord, workerWorkLocations } from '../../../packages/daemon/src/lib/work-locations.ts';

const run = resolve(process.argv.at(-1)!);
const mount = process.argv.length > 3 ? resolve(process.argv[2]!) : undefined;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
process.env.GIT_ALLOW_PROTOCOL = 'file';
if (mount) process.env.HYPERNEO_WORKER_ROOT = join(mount, 'workers');
const source = join(run, 'project');
const origin = join(run, 'origin.git');
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
git(run, 'init', '-q', '-b', 'dev', source);
git(run, 'init', '-q', '--bare', '-b', 'dev', origin);
git(source, 'config', 'user.name', 'Proof');
git(source, 'config', 'user.email', 'proof@example.invalid');
writeFileSync(join(source, 'tracked.txt'), 'published');
git(source, 'add', 'tracked.txt');
git(source, 'commit', '-qm', 'Published fixture');
git(source, 'remote', 'add', 'origin', origin);
git(source, 'push', '-qu', 'origin', 'dev');

const fixture = fileURLToPath(new URL('../../../packages/daemon/tests/fixtures/copilot-sdk.ts', import.meta.url));
const cli = join(run, 'bin/copilot');
writeFileSync(cli, `#!/usr/bin/env bun\nprocess.argv.push('--production-version', '--durable-inputs'); await import(${JSON.stringify(fixture)});\n`, { mode: 0o700 });
writeFileSync(join(run, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
process.env.COPILOT_CLI_PATH = cli;
writeFileSync(join(run, 'home/copilot-list.json'), '[]');

const codexHome = join(run, 'home/.codex');
const legacy = join(run, 'home/legacy-workspaces/worktrees/worker/project');
mkdirSync(codexHome);
git(source, 'worktree', 'add', '-q', '--detach', legacy, 'HEAD');
const codexRef = { adapter: 'codex-desktop', id: crypto.randomUUID() };
const rollout = join(run, 'codex-rollout.jsonl');
writeFileSync(rollout, '');
const native = new Database(join(codexHome, 'state_5.sqlite'));
try {
  native.exec(`CREATE TABLE projects (id TEXT, name TEXT, updated_at_ms INTEGER);
    CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT);
    CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT, first_user_message TEXT,
      cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT)`);
  native.prepare("INSERT INTO threads VALUES (?, 'Legacy worker', '', '', ?, 'vscode', 1, ?, ?)")
    .run(codexRef.id, legacy, Date.now(), rollout);
} finally {
  native.close();
}

const app = await createDaemonApp({
  config: {
    ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(run, 'data/daemon.db') }),
    disableGoalProcessing: true,
  },
  verbose: false,
});
const rpc = async <T>(name: string, input: object): Promise<T> => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'rpc.ts'), name, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: String(app.server.port) },
    stdout: 'pipe',
    stderr: 'inherit',
  });
  const [body, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  assert.equal(code, 0, body);
  return JSON.parse(body).reply;
};
const evidence: Record<string, unknown> = {};
const raw = app.db.getDatabase();
const record = (ref: WorkRef, checkout: string, todoId?: string, folder = source) =>
  recordWorkerStarted(raw, ref, { startedBy: 'proof', todoId, machine: hostname(), folder, checkout, harness: ref.adapter });
const start = async (title: string, exclusive = false, ownsOutputs = false) => {
  const id = exclusive
    ? await createDriverSession(app.sessionManager, source, title, undefined, undefined,
      undefined, undefined, false, undefined, undefined, undefined, true)
    : await createDriverSession(app.sessionManager, source, title);
  const tree = app.db.getSession(id)?.worktree;
  assert(tree);
  const ref = { adapter: 'hyperneo', id };
  record(ref, tree.worktreePath, undefined, ownsOutputs ? tree.worktreePath : source);
  return { ref, directory: tree.worktreePath };
};
const archive = async (key: string, ref: WorkRef) => {
  const result = await rpc<Result<WorkArchived>>('neo.session.archive', { ref });
  evidence[key] = result;
  return result;
};
const image = (name: string) => join(run, name + '.sparseimage');
const disk = (...args: string[]) => execFileSync('/usr/bin/hdiutil', args, { encoding: 'utf8' });
const createImage = (name: string, filesystem = 'APFS') =>
  disk('create', '-size', '128m', '-type', 'SPARSE', '-fs', filesystem, '-volname', name, image(name));
const attach = (name: string, path: string) => disk('attach', '-nobrowse', '-mountpoint', path, image(name));
const volume = (path: string) => {
  const plist = execFileSync('/usr/sbin/diskutil', ['info', '-plist', path]);
  return execFileSync('/usr/bin/plutil', ['-extract', 'VolumeUUID', 'raw', '-'], { input: plist }).toString().trim();
};
const blocker = mount && join(mount, '..', 'blocker');
let attached = false;
let blockerAttached = false;
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);

  if (mount && blocker) {
    assert.equal(process.platform, 'darwin');
    mkdirSync(mount, { recursive: true });
    mkdirSync(blocker);
    createImage('original');
    createImage('blocker');
    attach('original', mount);
    attached = true;
    mkdirSync(join(source, 'assets'));
    writeFileSync(join(source, 'assets', 'tracked.txt'), 'excluded');
    git(source, 'add', 'assets');
    git(source, 'commit', '-qm', 'Publish excluded fixture');
    git(source, 'push', '-q', 'origin', 'dev');
    git(source, 'config', 'hyperneo.workerExclude', 'assets/');
  }

  const clean = await start('Clean managed worker', false, true);
  assert.equal(git(clean.directory, 'status', '--porcelain', '--ignored'), '');
  const { builds, scratch } = workerWorkLocations(clean.directory);
  const output = join(builds, 'compiled.o');
  const temp = join(scratch, 'compiled.pcm');
  await prepareWorkerOutputs(clean.directory);
  writeFileSync(output, 'object');
  writeFileSync(temp, 'module');

  const startCopilot = (title: string) => rpc<Result<WorkStarted>>('work.start', {
    adapter: 'copilot-cli',
    place: { machine: hostname(), folder: source, name: 'Synthetic project' },
    title,
    model: 'synthetic-effort-model',
    effort: 'medium',
    message: 'settled',
  });
  const copilot = await startCopilot('Clean Copilot worker');
  assert(copilot.ok && copilot.value.checkout, JSON.stringify(copilot));
  const { ref: copilotRef, checkout: copilotCheckout, receipt } = copilot.value;
  const detail = await rpc<Result<WorkDetail>>('work.status', { ref: copilotRef, receipt });
  assert(detail.ok && detail.value.status === 'done', JSON.stringify(detail));
  unlinkSync(join(copilotCheckout, 'calls.jsonl'));
  let exclusiveRemains = false;
  if (mount && blocker) {
    renameSync(image('original'), image('unavailable'));
    try {
      await assert.rejects(skippedDirectories(copilotCheckout), /Worker checkout identity changed/);
      evidence.cleanupRefusedWithoutBinding = true;
      const resumed = await rpc<Result<WorkDelivery>>('work.send', {
        ref: copilotRef, message: 'settled',
      });
      evidence.resumedWithoutBinding = resumed;
      assert(resumed.ok && resumed.value.receipt, JSON.stringify(resumed));
      const settled = await rpc<Result<WorkDetail>>('work.status', {
        ref: copilotRef, receipt: resumed.value.receipt,
      });
      assert(settled.ok && settled.value.status === 'done', JSON.stringify(settled));
      const trace = join(copilotCheckout, 'calls.jsonl');
      assert.match(readFileSync(trace, 'utf8'), /Skipped assets\/ at checkout/);
      unlinkSync(trace);
    } finally {
      renameSync(image('unavailable'), image('original'));
    }
    unlinkSync(join(copilotCheckout, copilotRef.id + '.fixture.json'));
    assert.equal(git(copilotCheckout, 'status', '--porcelain', '--ignored'), '');
    const sparse = sparseRecord(copilotCheckout);
    const originalRecord = readFileSync(sparse, 'utf8');
    writeFileSync(sparse, originalRecord.replace(/\t[^\n]+/, ''));
    try {
      assert.deepEqual(await skippedDirectories(copilotCheckout, 'brief'), ['assets/']);
      renameSync(image('original'), image('unavailable'));
      try {
        assert.deepEqual(await skippedDirectories(copilotCheckout, 'worker'), ['assets/']);
        await assert.rejects(skippedDirectories(copilotCheckout), /Worker checkout identity changed/);
        evidence.workerReadReusedVolumeProof = true;
      } finally {
        renameSync(image('unavailable'), image('original'));
      }
    } finally {
      writeFileSync(sparse, originalRecord);
    }
    const copy = await start('Copied checkout');
    const exclusive = await start('Exclusive checkout', true);
    const old = await start('Legacy checkout record');
    const pointer = join(copilotCheckout, '.git');
    const before = lstatSync(pointer, { bigint: true });
    assert.equal(before.dev, lstatSync(mount, { bigint: true }).dev);
    const uuid = volume(mount);
    assert.deepEqual(await skippedDirectories(copilotCheckout), ['assets/']);
    disk('detach', mount);
    attached = false;
    copyFileSync(image('original'), image('copy'));
    attach('blocker', blocker);
    blockerAttached = true;
    attach('copy', mount);
    attached = true;
    assert.equal(volume(mount), uuid);
    const copyStat = lstatSync(pointer, { bigint: true });
    assert.equal(copyStat.ino, before.ino);
    assert.equal(copyStat.birthtimeNs, before.birthtimeNs);
    const copied = await archive('copied-volume', copy.ref);
    assert(copied.ok && !copied.value.worktree?.removed && existsSync(copy.directory), JSON.stringify(copied));
    disk('detach', mount);
    attached = false;
    attach('original', mount);
    attached = true;
    const after = lstatSync(pointer, { bigint: true });
    assert.notEqual(after.dev, before.dev);
    assert.equal(after.ino, before.ino);
    assert.equal(after.birthtimeNs, before.birthtimeNs);
    assert.equal(volume(mount), uuid);
    evidence.remount = { deviceChanged: true, sameInode: true, sameBirthtime: true, sameVolumeUuid: true };
    const exclusions = sparseRecord(copilotCheckout);
    const saved = readFileSync(exclusions);
    writeFileSync(exclusions, `${after.dev}:${after.ino}:${after.birthtimeNs}\nassets/`);
    try {
      await assert.rejects(skippedDirectories(copilotCheckout), /Worker checkout identity changed/);
      evidence.legacyExclusionsKept = true;
      evidence.legacyExclusionsForWorker = await skippedDirectories(copilotCheckout, 'worker');
      assert.equal(readFileSync(exclusions, 'utf8'), `${after.dev}:${after.ino}:${after.birthtimeNs}\nassets/`);
    } finally {
      writeFileSync(exclusions, saved);
    }
    const own = git(old.directory, 'rev-parse', '--absolute-git-dir');
    const legacyIdentity = [old.directory, join(old.directory, '.git'), own].map((path) => {
      const stat = lstatSync(path, { bigint: true });
      return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
    });
    const session = app.db.getSession(old.ref.id)!;
    await app.db.updateSession(old.ref.id, {
      metadata: { ...session.metadata, workerCheckoutIdentity: JSON.stringify([old.directory, own, ...legacyIdentity]) },
    });
    const oldResult = await archive('legacy-identity', old.ref);
    assert(oldResult.ok && !oldResult.value.worktree?.removed && existsSync(old.directory), JSON.stringify(oldResult));
    evidence.exclusions = await skippedDirectories(copilotCheckout).catch((error: Error) => error.message);
    const legacyOutput = await start('Legacy output receipt', false, true);
    await prepareWorkerOutputs(legacyOutput.directory);
    const locations = workerWorkLocations(legacyOutput.directory);
    const dirs = [locations.builds, locations.scratch];
    const legacyReceipts = dirs.map((path) => {
      const { dev, ino, birthtimeNs } = lstatSync(path, { bigint: true });
      const contents = [legacyOutput.directory, dev, ino, birthtimeNs].join('\n');
      writeFileSync(outputReceipt(path), contents);
      writeFileSync(join(path, 'compiled.o'), 'legacy output');
      return contents;
    });
    await prepareWorkerOutputs(legacyOutput.directory);
    const legacyOutputResult = await archive('legacy-output', legacyOutput.ref);
    assert(legacyOutputResult.ok && legacyOutputResult.value.worktree?.removed, JSON.stringify(legacyOutputResult));
    assert.deepEqual(dirs.map(path => readFileSync(outputReceipt(path), 'utf8')), legacyReceipts);
    assert(dirs.every(path => readFileSync(join(path, 'compiled.o'), 'utf8') === 'legacy output'));
    evidence.legacyOutputsRetained = dirs.length;
    const exclusiveReleased = await archive('exclusive', exclusive.ref);
    exclusiveRemains = !exclusiveReleased.ok || !exclusiveReleased.value.worktree?.removed || existsSync(exclusive.directory);
  }
  if (!mount) unlinkSync(join(copilotCheckout, copilotRef.id + '.fixture.json'));
  const released = await archive('hyperneo', clean.ref);
  const copilotReleased = await archive('copilot', copilotRef);
  evidence.outputs = { buildRemoved: !existsSync(output), scratchRemoved: !existsSync(temp) };
  assert.deepEqual(evidence.outputs, { buildRemoved: true, scratchRemoved: true });
  if (mount) {
    assert.deepEqual(evidence.exclusions, ['assets/']);
    assert.equal(exclusiveRemains, false, JSON.stringify(evidence.exclusive));
  }

  const replacement = await start('Replaced checkout');
  const moved = join(mount ?? run, 'original-checkout');
  git(source, 'worktree', 'move', replacement.directory, moved);
  git(source, 'worktree', 'add', '-q', '--detach', replacement.directory, 'HEAD');
  const replaced = await archive('replacement', replacement.ref);

  const occupied = await start('Open file');
  const open = openSync(join(occupied.directory, 'tracked.txt'), 'r');
  let held: Result<WorkArchived>;
  try {
    held = await archive('open-file', occupied.ref);
    assert(held.ok && held.value.worktree?.removed === false && existsSync(occupied.directory));
  } finally {
    closeSync(open);
  }
  const closed = await archive('closed-file', occupied.ref);

  const local = await start('Unpublished worker');
  git(local.directory, 'commit', '-qm', 'Unpublished', '--allow-empty');
  const unpublished = await archive('unpublished', local.ref);

  const dirty = await start('Edited worker');
  writeFileSync(join(dirty.directory, 'tracked.txt'), 'edited');
  const edited = await archive('dirty', dirty.ref);
  assert(!edited.ok && edited.reason === 'worker_folder_dirty' && existsSync(dirty.directory), JSON.stringify(edited));

  const shared = await start('Shared worker');
  const human = await app.sessionManager.createSession({
    title: 'Human chat', workspacePath: shared.directory, worktreeMode: 'direct',
  });
  const referenced = await archive('shared', shared.ref);

  const now = Date.now();
  const todos = new NeoAskTodoRepository(raw);
  const matter = todos.openMatter({ id: 'cleanup-proof', sessionId: 'neo:proof', projectId: null,
    originMessageId: null, title: 'Cleanup proof', request: 'Explain legacy cleanup', createdAt: now });
  const todo = todos.addTodo('legacy', matter.id, {
    title: 'Legacy worker', doneWhen: 'Done', instruction: null, named: null, check: null,
  }, now);
  const sessions = new NeoTodoSessionRepository(raw);
  sessions.create(todo.id, { verb: 'start', adapter: 'codex-desktop' });
  sessions.recordRef(todo.id, codexRef, now);
  record(codexRef, legacy, todo.id);
  todos.updateTodo(todo, { state: 'done', finishedAt: now }, now);
  const sweep = await rpc<{ kept: Record<string, string[]> }>('work.cleanup.sweep', {});
  evidence.legacy = Object.entries(sweep.kept).find(([, paths]) => paths.includes(legacy))?.[0] ?? null;

  assert(released.ok && released.value.worktree?.removed && !existsSync(clean.directory),
    `Clean HyperNeo worktree should be removed: ${JSON.stringify(released)}`);
  assert(copilotReleased.ok && copilotReleased.value.worktree?.removed && !existsSync(copilotCheckout),
    `Clean Copilot worktree should be removed: ${JSON.stringify(copilotReleased)}`);
  assert(replaced.ok && replaced.value.worktree?.reason?.includes('Exclusive ownership'));
  assert(existsSync(moved) && existsSync(replacement.directory));
  assert(closed.ok && closed.value.worktree?.removed && !existsSync(occupied.directory));
  assert(unpublished.ok && unpublished.value.worktree?.reason?.includes('unpushed') && existsSync(local.directory));
  assert(referenced.ok && referenced.value.worktree?.reason?.includes('open session') && existsSync(shared.directory));
  assert.equal(app.db.getSession(human)?.status, 'active');
  assert.equal(evidence.legacy, 'The worktree is outside its managed root; kept.');
  assert(existsSync(legacy));
  if (mount) {
    disk('detach', mount);
    attached = false;
    createImage('unsupported', 'HFS+');
    attach('unsupported', mount);
    attached = true;
    const unsupported = await startCopilot('Sparse worker without an APFS binding');
    evidence.unsupportedStart = unsupported;
    if (unsupported.ok) {
      assert(unsupported.value.checkout);
      const settled = await rpc<Result<WorkDetail>>('work.status', {
        ref: unsupported.value.ref, receipt: unsupported.value.receipt,
      });
      assert(settled.ok && settled.value.status === 'done', JSON.stringify(settled));
      const trace = join(unsupported.value.checkout, 'calls.jsonl');
      assert.match(readFileSync(trace, 'utf8'), /Skipped assets\/ at checkout/);
      unlinkSync(trace);
      unlinkSync(join(unsupported.value.checkout, unsupported.value.ref.id + '.fixture.json'));
      const result = await archive('unsupported-identity', unsupported.value.ref);
      assert(result.ok && result.value.worktree?.removed === false &&
        result.value.worktree.reason === 'Stable volume identity could not be recorded; kept.' &&
        existsSync(unsupported.value.checkout), JSON.stringify(result));
    }
    const unsupportedExclusive = await start('Exclusive worker without an APFS binding', true, true);
    await prepareWorkerOutputs(unsupportedExclusive.directory);
    const unsupportedOutputs = workerWorkLocations(unsupportedExclusive.directory);
    const files = [unsupportedOutputs.builds, unsupportedOutputs.scratch].map(path => join(path, 'compiled.o'));
    for (const file of files) writeFileSync(file, 'unverified output');
    const exclusiveResult = await archive('unsupported-exclusive', unsupportedExclusive.ref);
    assert(exclusiveResult.ok && exclusiveResult.value.worktree?.removed === false &&
      exclusiveResult.value.worktree.reason === 'Stable volume identity could not be recorded; kept.' &&
      existsSync(unsupportedExclusive.directory), JSON.stringify(exclusiveResult));
    const outputSweep = await rpc<{ outputs: Record<string, { directory: string }[]> }>('work.cleanup.sweep', {});
    const retainedOutputs = outputSweep.outputs.volume_binding_unverified?.map(row => row.directory);
    assert(retainedOutputs?.includes(unsupportedOutputs.builds) && retainedOutputs.includes(unsupportedOutputs.scratch), JSON.stringify(outputSweep.outputs));
    assert(files.every(path => readFileSync(path, 'utf8') === 'unverified output'));
    evidence.unverifiedOutputsRetained = files.length;
    assert.deepEqual(
      [evidence.legacyExclusionsForWorker, unsupported.ok],
      [['assets/'], true],
      JSON.stringify({ legacy: evidence.legacyExclusionsForWorker, unsupported })
    );
  }
  console.log(`PASS: ${mount ? 5 : 3} worktrees removed, including 1 after closing its file, ${mount ? 9 : 5} worktrees retained, 2 worker outputs removed, ${mount ? 2 : 0} legacy outputs retained, 1 human chat stayed open.`);
} finally {
  try {
    await app.cleanup();
  } finally {
    mkdirSync(join(run, 'evidence'), { recursive: true });
    writeFileSync(join(run, 'evidence/worker-checkout-identity.json'), JSON.stringify(evidence, null, 2));
    try {
      if (attached && mount) disk('detach', mount);
    } finally {
      if (blockerAttached && blocker) disk('detach', blocker);
    }
  }
}
