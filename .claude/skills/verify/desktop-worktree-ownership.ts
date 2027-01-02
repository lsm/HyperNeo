import * as fs from 'node:fs/promises';
import { workerTemporaryEnvironment, workerWorkEnvironment, workerWorkLocations } from '../../../packages/daemon/src/lib/work-locations.ts';
import { prepareWorkerOutputs } from '../../../packages/daemon/src/lib/work-cleanup/output-ownership.ts';
import { releaseWorkerOutputs } from '../../../packages/daemon/src/lib/work-cleanup/outputs.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { MessageHub, WebSocketClientTransport } from '../../../packages/shared/src/mod.ts';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { claudeTranscriptPath, createClaudeDesktopAdapter } from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import { CodexRequestError } from '../../../packages/daemon/src/lib/drivers/codex-app-server.ts';
import { createCodexDesktopAdapter } from '../../../packages/daemon/src/lib/drivers/codex-desktop-adapter.ts';
import {
  WorkArchivedSchema,
  WorkStartedSchema,
  type Result,
  type WorkArchived,
  type WorkRef,
} from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createWorkVerbOperations } from '../../../packages/daemon/src/lib/drivers/work-operations.ts';
import { configureLogger, getLoggerConfig, LogLevel, subscribeToStructuredLogs } from '../../../packages/daemon/src/lib/logger.ts';
import { WORKTREE_REFERENCED } from '../../../packages/daemon/src/lib/drivers/work-placement.ts';
import { checkOpenWorktreeSessions, createNeoSessionArchiveOperation, NEO_TODO_RELEASE_PRINCIPAL } from '../../../packages/daemon/src/lib/neo/session-archive-operation.ts';
import { readNeoTodoArchive } from '../../../packages/daemon/src/lib/neo/todo-release.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import type { FamilyOperationContext } from '../../../packages/daemon/src/lib/rpc-handlers/family-operations/context.ts';
import { createWorkCleanupRuntime } from '../../../packages/daemon/src/lib/work-cleanup/runtime.ts';
import { spawnProcess } from '../../../packages/daemon/src/lib/runtime-spawn/index.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { workStartedSessionReads, workStartedSessionWrites } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const trackedRecoveryOnly = process.argv.includes('--tracked-recovery');
if (trackedRecoveryOnly) process.env.HYPERNEO_TEST_OWN_PROCESSES = '1';
const source = join(run, 'source');
const origin = join(run, 'origin.git');
const legacyPlace = join(source, 'subfolder');
const unrelated = join(run, 'other-project');
const machine = hostname();
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd });
mkdirSync(legacyPlace, { recursive: true });
mkdirSync(unrelated);
git(run, 'init', '-q', '--bare', '-b', 'dev', origin);
git(source, 'init', '-q', '-b', 'dev');
git(source, 'config', 'user.name', 'Proof');
git(source, 'config', 'user.email', 'proof@example.com');
writeFileSync(join(source, '.gitignore'), '/.claude/\n/ignored.local\n');
git(source, 'add', '.gitignore');
git(source, 'commit', '-qm', 'published');
git(source, 'remote', 'add', 'origin', origin);
git(source, 'push', '-qu', 'origin', 'dev');

const codexHome = join(run, 'codex');
const codexWorktrees = join(run, 'home', '.codex', 'worktrees');
mkdirSync(codexHome);
const codexState = join(codexHome, 'state_5.sqlite');
let codexDb = new Database(codexState);
let codexOpen = true;
codexDb.exec('PRAGMA journal_mode = DELETE');
codexDb.exec(`CREATE TABLE projects (id TEXT, name TEXT, updated_at_ms INTEGER);
  CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT);
  CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT, first_user_message TEXT,
    cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT)`);
const codexRollout = join(run, 'rollout.jsonl');
writeFileSync(codexRollout, '');
let codexDirectory = '';
const retentionCases = ['dirty', 'unpushed', 'locked'] as const;
const archiveFolders = new Map<string, string>();
const lockedAtArchive = new Map<string, boolean>();
const archiveFailures = new Map<string, Error>();
const approvalReviews: Array<{ id: string; rolloutPath: string }> = [];
const worktreeEntry = (folder: string) => git(source, 'worktree', 'list', '--porcelain').toString()
  .split('\n\n').find((entry) => entry.startsWith(`worktree ${folder}\n`)) ?? '';
const codexServer = async () => ({
  call: async (method: string, params: Record<string, unknown>) => {
    if (method === 'model/list')
      return {
        data: [
          {
            id: 'proof-model',
            model: 'proof-model',
            displayName: 'Proof model',
            isDefault: true,
            supportedReasoningEfforts: [{ reasoningEffort: 'medium' }],
          },
        ],
        nextCursor: null,
      };
    if (method === 'thread/start') {
      codexDirectory = String(params.cwd);
      codexDb
        .prepare("INSERT INTO threads VALUES ('codex-proof', '', '', '', ?, 'vscode', 0, ?, ?)")
        .run(codexDirectory, Date.now(), codexRollout);
      return { thread: { id: 'codex-proof' }, model: 'proof-model', reasoningEffort: 'medium' };
    }
    if (method === 'thread/archive') {
      const id = String(params.threadId);
      const folder = archiveFolders.get(id);
      if (folder) lockedAtArchive.set(id, /^locked\b/m.test(worktreeEntry(folder)));
      const failure = archiveFailures.get(id);
      if (failure) throw failure;
      codexDb.prepare('UPDATE threads SET archived = 1 WHERE id = ?').run(String(params.threadId));
    }
    if (method === 'thread/unarchive')
      codexDb.prepare('UPDATE threads SET archived = 0 WHERE id = ?').run(String(params.threadId));
    return {};
  },
  close: async () => {},
});
const placement = {
  homeDir: process.env.HOME!,
  helperDir: join(process.env.HOME!, 'claude-desktop-helper'),
  machine,
  folderExists: existsSync,
  makeFolder: (path: string) => mkdirSync(path, { recursive: true }),
  gitCheckout: async () => ({ repo: source, linked: false }),
  now: Date.now,
  newId: () => 'proof-worker',
};
const codex = createCodexDesktopAdapter({
  ...placement,
  statePath: codexState,
  readSnapshot: (...args) => app.db.readCodexSnapshotAsync(...args),
  worktreesDir: codexWorktrees,
  spawn: spawnProcess,
  appServer: codexServer,
  bootstrapServer: codexServer,
  readApprovalReviews: async () => approvalReviews,
  prepareDesktopProject: async () => 'project-proof',
  startDesktopTurn: async () => {
    const { builds, scratch } = workerWorkLocations(codexDirectory, 'opening');
    const claimed = [builds, scratch].every(path => existsSync(path) &&
      existsSync(join(run, 'data/work/output-owners', basename(path) + '.' + basename(dirname(path)))));
    const previous = { adapter: 'codex-desktop', id: 'previous-worker' };
    await app.db.gateway.call(workStartedSessionWrites, 'recordStarted', previous, codexDirectory, {
      startedBy: 'fixture', machine, folder: codexDirectory, harness: previous.adapter,
    });
    await app.db.gateway.call(workStartedSessionWrites, 'recordArchived', previous, 'fixture');
    if (!claimed) await prepareWorkerOutputs(codexDirectory, 'opening');
    const object = join(builds, 'compiled.o');
    writeFileSync(object, 'opening turn');
    await releaseWorkerOutputs(app.db, previous);
    const kept = existsSync(object);
    sweepEvidence.opening = { claimed, kept };
    assert.deepEqual({ claimed, kept }, { claimed: true, kept: true });
    return 'turn-proof';
  },
});
const claudeDirectory = join(source, '.claude/worktrees/neo-proof-wo');
const projectsDir = join(run, 'claude-projects');
const sessionsDir = join(run, 'claude-sessions');
const scope = join(sessionsDir, 'account', 'scope');
mkdirSync(scope, { recursive: true });
const claude = createClaudeDesktopAdapter({
  ...placement,
  projectsDir,
  sessionsDir,
  liveSessions: async () => [],
  spawn: (args, options) => {
    if (args.includes('--worktree')) {
      assert.equal(options?.cwd, source);
      assert.equal(args[args.indexOf('--worktree') + 1], 'neo-proof-wo');
      git(source, 'worktree', 'add', '--quiet', '--detach', claudeDirectory, 'HEAD');
      const transcript = join(
        projectsDir,
        claudeDirectory.replace(/[/.]/g, '-'),
        'proof-worker.jsonl'
      );
      mkdirSync(dirname(transcript), { recursive: true });
      appendFileSync(
        transcript,
        JSON.stringify({
          type: 'user',
          uuid: 'prepare',
          timestamp: new Date().toISOString(),
          message: { content: args.at(-1) },
        }) + '\n'
      );
    }
    if (args.includes('--desktop')) {
      assert.equal(options?.cwd, claudeDirectory);
      const settings = JSON.parse(readFileSync(join(claudeDirectory, '.claude/settings.local.json'), 'utf8'));
      assert.equal(settings.env.HYPERNEO_BUILDS, workerWorkLocations(claudeDirectory, 'opening').builds);
      writeFileSync(
        join(scope, 'local_proof-worker.json'),
        JSON.stringify({
          sessionId: 'local_proof-worker',
          cliSessionId: 'proof-worker',
          cwd: claudeDirectory,
          title: 'Proof',
          lastActivityAt: Date.now(),
          permissionMode: 'auto',
        })
      );
    }
    return {
      stdout: null,
      stderr: new Response('').body,
      exited: Promise.resolve(0),
      exitCode: 0,
      kill: () => {},
    };
  },
  sleep: async () => {},
});
const config = {
  ...getConfig({
    host: '127.0.0.1',
    port: 0,
    dbPath: join(run, 'data/daemon.db'),
    workspaceRoot: process.env.HOME!,
  }),
  disableGoalProcessing: true,
};
const app = await createDaemonApp({ config, verbose: false });
assert.notEqual(app.server.port, 8399);
const transport = new WebSocketClientTransport({
  url: `ws://127.0.0.1:${app.server.port}/ws`,
  autoReconnect: false,
  createSocket: createLocalSocket,
});
const hub = new MessageHub({ defaultSessionId: 'global' });
hub.registerTransport(transport);
const loggerConfig = getLoggerConfig();
const removals: string[] = [];
const unsubscribeLogs = subscribeToStructuredLogs((event) => {
  if (event.module === 'hyperneo:daemon:work-placement' && /^Removed (generated-only )?worker worktree/.test(event.message))
    removals.push(event.message);
});
const sweepEvidence: Record<string, unknown> = {};
const evidence: Array<{
  adapter: string;
  directory: string;
  execution?: { directory: string };
  worker: unknown;
  archived: unknown;
  wrongProject: unknown;
  exists: boolean;
}> = [];

function recordArchivedClaudeTranscript(cwd: string, cliSessionId: string) {
  const path = claudeTranscriptPath(projectsDir, { cwd, cliSessionId })!;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    type: 'user', timestamp: new Date(Date.now() - 1_000).toISOString(),
    message: { role: 'user', content: 'Synthetic input before release' },
  }) + '\n');
}

async function verifyTrackedSettingsOverlay() {
  const adapters = () => [codex, claude];
  const archive = createNeoSessionArchiveOperation({
    adapters,
    remote: { list: () => [], invoke: async () => ({}) },
    daemonName: 'proof',
    db: app.db,
    freshAdapters: async () => adapters(),
    workerCheckout: (ref) => app.db.gateway.call(workStartedSessionReads, 'workerCheckout', ref),
  });
  for (const variant of ['managed-overlay', 'legacy-job-overlay', 'user-edit', 'formatted-edit'] as const) {
    const checkout = join(source, '.claude', 'worktrees', variant);
    git(source, 'worktree', 'add', '--quiet', '--detach', checkout, 'HEAD');
    const setting = '.claude/settings.local.json';
    const settingFile = join(checkout, setting);
    mkdirSync(dirname(settingFile), { recursive: true });
    const baseline = { env: { CUSTOM_CHOICE: 'keep original value' }, permissions: { allow: ['account setting'] } };
    const committed = JSON.stringify(baseline);
    writeFileSync(settingFile, committed);
    git(checkout, 'add', '-f', '--', setting);
    git(checkout, 'commit', '-qm', 'Publish settings baseline');
    git(checkout, 'push', '-q', 'origin', 'HEAD:refs/heads/' + variant);
    const job = variant === 'legacy-job-overlay' ? variant : undefined;
    const current = workerWorkEnvironment(checkout, job);
    const oldEnv = job ? Object.fromEntries(Object.entries(current).filter(([name]) =>
      !Object.hasOwn(workerTemporaryEnvironment(''), name)
    )) : current;
    const changed = JSON.stringify({
      ...baseline,
      env: { ...baseline.env, ...oldEnv },
      ...(variant === 'user-edit' && { permissions: { allow: ['new user choice'] } }),
    }, null, variant === 'formatted-edit' ? 2 : undefined);
    writeFileSync(settingFile, changed);
    const id = 'local_settings_fixture_' + variant;
    const cliSessionId = 'settings-fixture-' + variant;
    const ref = { adapter: claude.id, id };
    recordArchivedClaudeTranscript(checkout, cliSessionId);
    writeFileSync(join(scope, id + '.json'), JSON.stringify({
      sessionId: id, cliSessionId, title: variant,
      lastActivityAt: Date.now(), cwd: checkout, originCwd: source, isArchived: true,
    }));
    await app.db.gateway.call(workStartedSessionWrites, 'recordStarted', ref, checkout, {
      startedBy: 'proof', machine, folder: source, checkout, harness: claude.id, todoId: job,
    });
    const result = await archive.execute({ ref }, {
      source: 'internal', principal: NEO_TODO_RELEASE_PRINCIPAL,
      releaseSince: Date.now(), releaseCheckout: checkout,
    }) as Result<WorkArchived>;
    if (variant === 'managed-overlay' || variant === 'legacy-job-overlay') {
      assert(result.ok, JSON.stringify(result));
      const outcome = WorkArchivedSchema.parse(result.value).worktree;
      assert(outcome?.removed, 'The archived worktree with only a generated settings overlay was kept.');
      assert(!existsSync(checkout));
      const ancestor = git(source, 'show', 'refs/remotes/origin/' + variant + ':' + setting).toString();
      assert.equal(ancestor, committed);
    } else {
      assert(!result.ok && result.reason === 'worker_folder_dirty', JSON.stringify(result));
      assert.equal(readFileSync(settingFile, 'utf8'), changed);
    }
  }
  console.log('PASS: reclaimed the generated settings-only checkout and retained the user edit.');
}

async function verifyTrackedRecovery(aliased = false) {
  const untracked = process.argv.includes('--untracked-recovery');
  const lateDraft = process.argv.includes('--late-untracked-edit');
  const draft = 'result-draft.bin';
  const payload = Buffer.from([0, 17, 255, 42]);
  const latePayload = Buffer.from([0, 18, 255, 42]);
  const caller = { source: 'rpc', principal: 'local' } as const;
  const releaseSince = Date.now() - 1_000;
  const releaseCaller = { source: 'internal', principal: NEO_TODO_RELEASE_PRINCIPAL, releaseSince } as const;
  const adapters = () => [codex, claude];
  const recoverId = aliased ? 'aliased-tracked-recovery' : 'tracked-recovery';
  const checkouts = join(codexWorktrees, 'proof-checkouts');
  const canonicalCheckout = join(checkouts, recoverId);
  const alias = join(codexWorktrees, 'aliased-checkouts');
  const recoveryCheckout = aliased ? join(alias, recoverId) : canonicalCheckout;
  const matterId = `${recoverId}-matter`;
  const recoveryRollout = join(run, `${recoverId}.jsonl`);
  git(source, 'worktree', 'add', '--quiet', '--detach', canonicalCheckout, 'HEAD');
  if (aliased) symlinkSync(checkouts, alias, 'junction');
  const original = realpathSync(canonicalCheckout);
  writeFileSync(join(recoveryCheckout, '.gitignore'), 'staged\n');
  git(recoveryCheckout, 'add', '.gitignore');
  writeFileSync(join(recoveryCheckout, '.gitignore'), 'working\n');
  if (untracked) writeFileSync(join(recoveryCheckout, draft), payload, { mode: 0o600 });
  writeFileSync(recoveryRollout, JSON.stringify({
    type: 'session_meta', timestamp: new Date(releaseSince - 1).toISOString(),
  }) + '\n');
  codexDb.prepare("INSERT INTO threads VALUES (?, '', '', '', ?, 'vscode', 0, ?, ?)")
    .run(recoverId, recoveryCheckout, Date.now(), recoveryRollout);
  archiveFolders.set(recoverId, recoveryCheckout);
  const recoveryRef = { adapter: codex.id, id: recoverId };
  await app.db.gateway.call(workStartedSessionWrites, 'recordStarted', recoveryRef, recoveryCheckout, {
    startedBy: 'proof', machine, folder: source, checkout: recoveryCheckout, harness: codex.id,
  });
  const recoveryArchive = createNeoSessionArchiveOperation({
    adapters,
    remote: { list: () => [], invoke: async () => ({}) },
    daemonName: 'proof',
    db: app.db,
    freshAdapters: async () => {
      if (aliased && !existsSync(original)) {
        codexDb.prepare("INSERT OR IGNORE INTO threads VALUES ('late-canonical-owner', '', '', '', ?, 'vscode', 0, ?, ?)")
          .run(original, Date.now(), recoveryRollout);
      }
      if (lateDraft && !existsSync(original)) {
        const recoveryRoot = join(run, 'data', 'work', 'recovery');
        for (const receipt of readdirSync(recoveryRoot)) {
          const root = join(recoveryRoot, receipt);
          const moved = readdirSync(root).find((name) => name.startsWith('checkout-'));
          if (moved) writeFileSync(join(root, moved, 'worktree', draft), latePayload);
        }
      }
      return adapters();
    },
    workerCheckout: (ref) => app.db.gateway.call(workStartedSessionReads, 'workerCheckout', ref),
  });
  const refused = await recoveryArchive.execute({ ref: recoveryRef }, caller) as Result<WorkArchived>;
  assert(!refused.ok && /files? left/.test(refused.detail ?? ''), JSON.stringify(refused));
  const normalRelease = await recoveryArchive.execute(
    { ref: recoveryRef },
    { ...releaseCaller, releaseRequiresCleanFolder: true }
  ) as Result<WorkArchived>;
  assert(!normalRelease.ok && normalRelease.reason === 'worker_folder_dirty', JSON.stringify(normalRelease));
  if (untracked) {
    const legacyRelease = await recoveryArchive.execute({ ref: recoveryRef }, releaseCaller) as Result<WorkArchived>;
    assert(!legacyRelease.ok && legacyRelease.reason === 'worker_folder_dirty', JSON.stringify(legacyRelease));
  }
  assert.equal(readFileSync(join(recoveryCheckout, '.gitignore'), 'utf8'), 'working\n');
  assert.equal(git(recoveryCheckout, 'show', ':.gitignore').toString(), 'staged\n');
  assert.equal(readFileSync(join(source, '.gitignore'), 'utf8'), '/.claude/\n/ignored.local\n');
  const todos = new NeoAskTodoRepository(app.db.getDatabase());
  const bindings = new NeoTodoSessionRepository(app.db.getDatabase());
  todos.openMatter({
    id: matterId, sessionId: 'proof', projectId: null, sourcePlan: null,
    originMessageId: null, title: 'Track closeout', request: 'Release a worker', createdAt: releaseSince,
  });
  todos.addTodo(recoverId, matterId, {
    title: 'Tracked closeout', doneWhen: 'The work is delivered', instruction: 'Close out', named: null,
  }, releaseSince);
  bindings.create(recoverId, { verb: 'send', ref: recoveryRef });
  bindings.bind(recoverId, recoveryRef, releaseSince);
  todos.updateTodo(todos.getTodo(recoverId)!, { state: 'removed' }, releaseSince);
  const later = `${recoverId}-follow-up`;
  todos.addTodo(later, matterId, {
    title: 'Completed follow-up', doneWhen: 'The work is delivered', instruction: 'Close out', named: null,
  }, releaseSince + 1);
  bindings.create(later, { verb: 'send', ref: recoveryRef });
  bindings.bind(later, recoveryRef, releaseSince + 1);
  todos.updateTodo(todos.getTodo(later)!, { state: 'done', finishedAt: releaseSince + 1 }, releaseSince + 1);
  const registry = createOperationRegistry([
    ...createWorkVerbOperations({ adapters, remote: { list: () => [], invoke: async () => ({}) }, daemonName: 'proof' }),
    recoveryArchive,
  ]);
  const sweep = createWorkCleanupRuntime({
    deps: { db: app.db, config, jobProcessor: { register: () => {} }, sessionManager: { getOperationRegistry: () => registry } },
    neoPacks: () => [{ finishedWorktreeOwners: async () => [recoveryRef] }],
  } as unknown as FamilyOperationContext);
  const swept = await sweep.execute({}, caller);
  const dirty = untracked ? '2 files left: .gitignore, result-draft.bin' : '1 file left: .gitignore';
  assert.deepEqual(swept.kept['worker_folder_dirty: ' + dirty], [recoveryCheckout], JSON.stringify(swept));
  if (untracked) assert.deepEqual(readFileSync(join(recoveryCheckout, draft)), payload);
  assert.equal(swept.removed.length, 0, JSON.stringify(swept));
  assert.equal(codexDb.prepare('SELECT archived FROM threads WHERE id = ?').get(recoverId)?.archived, 0);
  assert.equal(readFileSync(join(recoveryCheckout, '.gitignore'), 'utf8'), 'working\n');
  sweepEvidence.trackedCloseout = { normalReleaseRefused: true, sweepRefused: true, indexAndWorktreeUnchanged: true };
  console.log('PASS: normal release and the sweep kept the active worker and its edits.');

  git(source, 'worktree', 'lock', '--reason', 'HyperNeo retained this worktree during Codex archive', '--', recoveryCheckout);
  codexDb.prepare('UPDATE threads SET archived = 1 WHERE id = ?').run(recoverId);
  if (untracked && process.platform !== 'win32') {
    const external = join(run, 'external-fixture.txt');
    const link = join(recoveryCheckout, 'external-link.txt');
    writeFileSync(external, 'external fixture');
    symlinkSync(external, link);
    const rejected = await recoveryArchive.execute({ ref: recoveryRef }, releaseCaller) as Result<WorkArchived>;
    assert(!rejected.ok || rejected.value.worktree?.removed === false, JSON.stringify(rejected));
    assert(existsSync(link));
    assert.equal(readFileSync(external, 'utf8'), 'external fixture');
    await fs.unlink(link);
  }
  const recoveredArchive = await recoveryArchive.execute({ ref: recoveryRef }, releaseCaller) as Result<WorkArchived>;
  assert(recoveredArchive.ok, JSON.stringify(recoveredArchive));
  const outcome = WorkArchivedSchema.parse(recoveredArchive.value).worktree;
  assert(outcome?.removed && outcome.recoveryDirectory, JSON.stringify(recoveredArchive));
  assert(!existsSync(recoveryCheckout));
  const retained = readdirSync(outcome.recoveryDirectory).filter((name) => name.startsWith('checkout-'));
  let savedDraft: Buffer | undefined;
  if (untracked) {
    const receipt = JSON.parse(readFileSync(join(outcome.recoveryDirectory, 'receipt.json'), 'utf8'));
    const item = receipt.files.find((entry: { path: string }) => entry.path === draft);
    assert(item && item.mode === 0o600);
    savedDraft = readFileSync(join(outcome.recoveryDirectory, item.file));
    assert.deepEqual(savedDraft, payload);
    if (lateDraft) {
      assert.equal(retained.length, 1);
      assert.deepEqual(readFileSync(join(outcome.recoveryDirectory, retained[0], 'worktree', draft)), latePayload);
      console.log('PASS: kept the archived draft and its late edit.');
      return;
    }
  }
  if (aliased) {
    assert.equal(codexDb.prepare("SELECT archived FROM threads WHERE id = 'late-canonical-owner'").get()?.archived, 0);
    assert.equal(retained.length, 1, 'The new session references the physical location of the original checkout.');
    const moved = join(outcome.recoveryDirectory, retained[0], 'worktree');
    assert.equal(git(moved, 'show', ':.gitignore').toString(), 'staged\n');
    assert.equal(readFileSync(join(moved, '.gitignore'), 'utf8'), 'working\n');
    console.log('PASS: the archive kept the checkout for the new session using its original physical path.');
    return;
  }
  const base = git(source, 'rev-parse', 'HEAD').toString().trim();
  assert.equal(git(source, 'rev-parse', `refs/hyperneo/recovery/${base}`).toString().trim(), base);
  const scratch = join(run, 'recovery-readback');
  git(source, 'worktree', 'add', '--quiet', '--detach', scratch, 'HEAD');
  git(scratch, 'apply', '--index', join(outcome.recoveryDirectory, 'staged.patch'));
  assert.equal(git(scratch, 'show', ':.gitignore').toString(), 'staged\n');
  assert.equal(readFileSync(join(outcome.recoveryDirectory, 'working-0'), 'utf8'), 'working\n');
  assert.deepEqual(retained, [], 'Completed archive kept a full checkout after saving the edits.');
  assert.equal(git(source, 'worktree', 'list', '--porcelain').toString().includes(outcome.recoveryDirectory), false);
  writeFileSync(join(scratch, '.gitignore'), readFileSync(join(outcome.recoveryDirectory, 'working-0')));
  assert.equal(readFileSync(join(scratch, '.gitignore'), 'utf8'), 'working\n');
  assert.equal(git(scratch, 'show', ':.gitignore').toString(), 'staged\n');
  if (savedDraft) {
    writeFileSync(join(scratch, draft), savedDraft, { mode: 0o600 });
    assert.deepEqual(readFileSync(join(scratch, draft)), payload);
    assert.equal(git(scratch, 'status', '--porcelain', '--', draft).toString(), '?? result-draft.bin\n');
    console.log('PASS: restored the archived draft as an untracked file.');
  }
  sweepEvidence.trackedRecovery = { removed: true, stageRestored: true, workingBytesVerified: true };
  console.log('PASS: the archive reclaimed the checkout and restored staged and working edits.');
}


async function verifyClaudeTrackedRecovery() {
  const adapters = () => [codex, claude];
  const archive = createNeoSessionArchiveOperation({
    adapters,
    remote: { list: () => [], invoke: async () => ({}) },
    daemonName: 'proof',
    db: app.db,
    freshAdapters: async () => adapters(),
    workerCheckout: (ref) => app.db.gateway.call(workStartedSessionReads, 'workerCheckout', ref),
  });
  const sourceAlias = join(run, 'aliased-project');
  symlinkSync(source, sourceAlias, 'junction');
  for (const [layout, canonicalCheckout] of [
    ['shared', claudeDirectory],
    ['standalone', join(run, 'home', 'HyperNeo/Workers/claude-worktrees', 'tracked-recovery')],
  ] as const) {
    git(source, 'worktree', 'add', '--quiet', '--detach', canonicalCheckout, 'HEAD');
    const checkout = layout === 'shared'
      ? join(sourceAlias, '.claude', 'worktrees', basename(canonicalCheckout))
      : canonicalCheckout;
    writeFileSync(join(checkout, '.gitignore'), 'claude staged\n');
    git(checkout, 'add', '.gitignore');
    writeFileSync(join(checkout, '.gitignore'), 'claude working\n');
    const id = `local_claude-recovery-${layout}`;
    const cliSessionId = `claude-recovery-${layout}`;
    const ref = { adapter: claude.id, id };
    recordArchivedClaudeTranscript(checkout, cliSessionId);
    writeFileSync(join(scope, `${id}.json`), JSON.stringify({
      sessionId: id,
      cliSessionId,
      title: 'Tracked Claude recovery',
      lastActivityAt: Date.now(),
      cwd: checkout,
      originCwd: source,
      isArchived: true,
    }));
    await app.db.gateway.call(workStartedSessionWrites, 'recordStarted', ref, checkout, {
      startedBy: 'proof', machine, folder: source, checkout, harness: claude.id,
    });
    const recovered = await archive.execute({ ref }, {
      source: 'internal', principal: NEO_TODO_RELEASE_PRINCIPAL,
      releaseSince: Date.now(), releaseCheckout: checkout,
    }) as Result<WorkArchived>;
    assert(recovered.ok, JSON.stringify(recovered));
    const outcome = WorkArchivedSchema.parse(recovered.value).worktree;
    assert(outcome?.removed && outcome.recoveryDirectory, JSON.stringify(recovered));
    assert(!existsSync(checkout));
    assert.deepEqual(readdirSync(outcome.recoveryDirectory).filter((name) => name.startsWith('checkout-')),
      [], `Claude ${layout} archive kept a full checkout after saving the edits.`);
    const restore = join(run, `claude-readback-${layout}`);
    git(source, 'worktree', 'add', '--quiet', '--detach', restore, 'HEAD');
    git(restore, 'apply', '--index', join(outcome.recoveryDirectory, 'staged.patch'));
    writeFileSync(join(restore, '.gitignore'), readFileSync(join(outcome.recoveryDirectory, 'working-0')));
    assert.equal(git(restore, 'show', ':.gitignore').toString(), 'claude staged\n');
    assert.equal(readFileSync(join(restore, '.gitignore'), 'utf8'), 'claude working\n');
    console.log(`PASS: the Claude ${layout} archive reclaimed the checkout and restored its edits.`);
  }
}

async function verifyArchiveWithPrivateReference(aliased: boolean) {
  assert.equal(process.platform, 'darwin');
  const id = 'archive-personal-reference';
  const checkout = join(codexWorktrees, 'proof-checkouts', id);
  git(source, 'worktree', 'add', '--quiet', '--detach', checkout, 'HEAD');
  const personal = join(run, 'home', 'Documents', 'unrelated');
  const sessionPath = aliased ? join(run, 'private-link') : personal;
  mkdirSync(dirname(personal), { recursive: true });
  if (aliased) {
    symlinkSync(checkout, personal);
    symlinkSync(personal, sessionPath);
    assert.equal(realpathSync(sessionPath), realpathSync(checkout));
  } else {
    mkdirSync(personal);
  }
  const insert = codexDb.prepare("INSERT INTO threads VALUES (?, '', '', '', ?, 'vscode', 0, ?, ?)");
  insert.run(id, checkout, Date.now(), codexRollout);
  const blocker = 'private-reference';
  insert.run(blocker, sessionPath, Date.now(), codexRollout);
  const ref = { adapter: codex.id, id };
  await app.db.gateway.call(workStartedSessionWrites, 'recordStarted', ref, checkout, {
    startedBy: 'proof', machine, folder: source, checkout, harness: codex.id,
  });
  const adapters = () => [codex, claude];
  const archive = createNeoSessionArchiveOperation({
    adapters,
    remote: { list: () => [], invoke: async () => ({}) },
    daemonName: 'proof',
    db: app.db,
    freshAdapters: async () => adapters(),
    workerCheckout: (worker) => app.db.gateway.call(workStartedSessionReads, 'workerCheckout', worker),
  });
  const result = await archive.execute({ ref }, { source: 'rpc', principal: 'local' }) as Result<WorkArchived>;
  assert(result.ok, JSON.stringify(result));
  const outcome = WorkArchivedSchema.parse(result.value).worktree;
  assert.equal(outcome?.removed, false);
  assert.equal(outcome?.reason, 'An open session path could not be verified; the worktree was kept. Session: codex-desktop:private-reference');
  const release = readNeoTodoArchive({ kind: 'completed', value: result });
  assert('reason' in release && release.reason.code === 'worktree_in_use', JSON.stringify(release));
  assert(release.reason.pending.includes('codex-desktop:private-reference'));
  assert(!release.reason.pending.includes(personal));
  assert(!release.reason.pending.includes(sessionPath));
  assert(existsSync(checkout));
  const archived = (thread: string) => codexDb.prepare('SELECT archived FROM threads WHERE id = ?').get(thread)?.archived;
  assert.equal(archived(id), 1);
  assert.equal(archived(blocker), 0);
  sweepEvidence.privateReference = { aliased, reason: outcome.reason, kept: true, blockerOpen: true };
  console.log('PASS: kept the worktree and named the blocking session without revealing its path.');
}

archiveProof: try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  configureLogger({ level: LogLevel.INFO, filter: ['hyperneo:daemon:work-placement'], excludeFilter: [] });
  if (process.argv.includes('--archive-protected-reference')) {
    await verifyArchiveWithPrivateReference(process.argv.includes('--aliased-protected-reference'));
    break archiveProof;
  }
  if (process.argv.includes('--untracked-recovery')) {
    await verifyTrackedRecovery();
    break archiveProof;
  }
  if (trackedRecoveryOnly) {
    await verifyTrackedRecovery();
    await verifyClaudeTrackedRecovery();
    await verifyTrackedRecovery(true);
    break archiveProof;
  }
  if (process.argv.includes('--settings-overlay')) {
    await verifyTrackedSettingsOverlay();
    break archiveProof;
  }
  codexDb.prepare("INSERT INTO threads VALUES ('busy', 'Open', '', '', ?, 'vscode', 0, 1, ?)").run(source, codexRollout);
  codexDb.exec('BEGIN EXCLUSIVE');
  const began = performance.now();
  const released = new Promise<number>((resolve) => setTimeout(() => {
    codexDb.exec('ROLLBACK');
    resolve(Math.round(performance.now() - began));
  }, 300));
  const check = await checkOpenWorktreeSessions(source, undefined, [codex]).finally(async () => {
    console.log('Codex lock released after', await released, 'ms');
  });
  assert.equal(check, WORKTREE_REFERENCED);
  assert((await released) < 1000);
  codexDb.exec("DELETE FROM threads; PRAGMA journal_mode = WAL");
  const adapters = () => [codex, claude];
  const deps = {
    adapters,
    remote: { list: () => [], invoke: async () => ({}) },
    daemonName: 'proof',
    recordStarted: (
      ...args: Parameters<
        NonNullable<Parameters<typeof createWorkVerbOperations>[0]['recordStarted']>
      >
    ) => app.db.gateway.call(workStartedSessionWrites, 'recordStarted', ...args),
  };
  const verbs = createWorkVerbOperations(deps);
  const start = verbs.find(({ name }) => name === 'work.start')!;
  const archive = createNeoSessionArchiveOperation({ ...deps, db: app.db, freshAdapters: async () => adapters() });
  const caller = { source: 'rpc', principal: 'local' } as const;
  const registry = createOperationRegistry([...verbs, archive]);
  const finished: WorkRef[] = [];
  const runtime = createWorkCleanupRuntime({
    deps: {
      db: app.db,
      config,
      jobProcessor: { register: () => {} },
      sessionManager: { getOperationRegistry: () => registry },
    },
    neoPacks: () => [{ finishedWorktreeOwners: async () => finished }],
  } as unknown as FamilyOperationContext);
  if (process.argv.includes('--stalled-session')) {
    const { spyOn } = await import('bun:test');
    const { constants } = await import('node:fs');
    const { watch, symlinkSync } = await import('node:fs');
    const stalled = join(run, 'session-link');
    symlinkSync(unrelated, stalled);
    const fifo = join(run, 'lookup');
    const entered = join(run, 'entered');
    execFileSync('mkfifo', [fifo]);
    writeFileSync(join(scope, 'local_peer.json'), JSON.stringify({ sessionId: 'local_peer', cwd: stalled, originCwd: unrelated }));
    const directories = [];
    for (const id of ['first', 'second']) {
      const checkout = join(codexWorktrees, id, 'repo');
      directories.push(checkout);
      git(source, 'worktree', 'add', '--quiet', '--detach', checkout, 'HEAD');
      git(source, 'worktree', 'lock', '--reason', 'HyperNeo retained this worktree during Codex archive', checkout);
      codexDb.prepare("INSERT INTO threads VALUES (?, '', '', '', ?, 'vscode', 1, ?, ?)")
        .run(id, checkout, Date.now(), codexRollout);
      const ref = { adapter: codex.id, id };
      finished.push(ref);
      await app.db.gateway.call(workStartedSessionWrites, 'recordStarted', ref, checkout, {
        startedBy: 'proof', machine, folder: source, checkout, harness: codex.id,
      });
      await app.db.gateway.call(workStartedSessionWrites, 'recordArchived', ref, 'fixture');
    }
    const original = fs.realpath;
    const lookup = spyOn(fs, 'realpath').mockImplementation(async (path, options) => {
      if (path === stalled) {
        writeFileSync(entered, String(process.pid));
        await fs.readFile(fifo);
      }
      return original(path, options);
    });
    let blockCheckout = true;
    let holdExit = false;
    let starts = 0;
    let signals = 0;
    let release: (() => Promise<number>) | undefined;
    const spawn = Bun.spawn.bind(Bun);
    const worker = spyOn(Bun, 'spawn').mockImplementation((args, options) => {
      if (Array.isArray(args) && args[0] === process.execPath && args[1] === '-e') {
        const inject = `
          const io = require('node:fs/promises');
          const resolvePath = io.realpath;
          io.realpath = async (path) => {
            if (process.platform === 'darwin' && path === ${JSON.stringify(unrelated)})
              throw new Error('Opened an unrelated directory');
            if (path === ${JSON.stringify(stalled)} || path === ${JSON.stringify(directories[0])} && ${blockCheckout}) {
              await io.writeFile(${JSON.stringify(entered)}, String(process.pid));
              await io.readFile(${JSON.stringify(fifo)});
            }
            return resolvePath(path);
          };
        `;
        const child = spawn([args[0], args[1], inject + args[2], ...args.slice(3)], options);
        if (!holdExit) return child;
        starts++;
        release = () => {
          child.kill('SIGKILL');
          return child.exited;
        };
        return {
          stdin: child.stdin, stdout: child.stdout, exited: child.exited,
          get exitCode() { return child.exitCode; },
          kill: (signal) => { assert.equal(signal, 'SIGKILL'); signals++; },
        };
      }
      return spawn(args, options);
    });
    await transport.connect();
    let last = performance.now();
    let longest = 0;
    const heartbeat = setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }, 10);
    let healthy = false;
    const watcher = watch(run, async (_, name) => {
      if (name !== 'entered') return;
      watcher.close();
      const status = await hub.request<{ status: string }>('system.health', {});
      healthy = status.status === 'ok';
    });
    let expired = false;
    const guard = setTimeout(() => {
      expired = true;
      closeSync(openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK));
    }, 15_000);
    try {
      const result = await runtime.execute({}, caller);
      clearTimeout(guard);
      console.log(JSON.stringify({ expired, healthy, entered: existsSync(entered), result }));
      assert(!expired, 'Sweep stalled while resolving an open session path');
      console.log({ longest });
      assert(longest < 1_000);
      assert(healthy);
      const pid = Number(readFileSync(entered, 'utf8'));
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      assert.throws(() => openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK), { code: 'ENXIO' });
      assert.equal(result.removed.length, 1);
      const kept = directories.filter((path) => existsSync(path));
      assert.deepEqual(kept, [directories[0]]);
      assert.deepEqual(Object.entries(result.kept).find(([key]) => /timed out/i.test(key))?.[1], kept);
      rmSync(entered);
      holdExit = true;
      let overdue = false;
      const unblock = setTimeout(() => {
        overdue = true;
        void release?.();
      }, 10_000);
      try {
        const delayed = await runtime.execute({}, caller);
        assert(!overdue, 'Sweep waited indefinitely for child exit');
        assert.equal(signals, 1);
        assert.deepEqual(Object.values(delayed.kept).flat(), kept);
        const deferred = await runtime.execute({}, caller);
        assert.deepEqual(Object.values(deferred.kept).flat(), kept);
        assert.equal(starts, 1);
        assert(existsSync(kept[0]));
        console.log('PASS: two sweeps finished with one unconfirmed child and no replacement.');
      } finally {
        clearTimeout(unblock);
        holdExit = false;
        if (!overdue) await release?.();
      }
      blockCheckout = false;
      const alias = stalled;
      rmSync(alias);
      const nested = join(kept[0], 'nested');
      mkdirSync(nested);
      symlinkSync(nested, alias);
      const peer = join(scope, 'local_peer.json');
      writeFileSync(peer, JSON.stringify({ sessionId: 'local_peer', cwd: alias }));
      const referenced = await runtime.execute({}, caller);
      assert.deepEqual(referenced.kept[WORKTREE_REFERENCED], kept, JSON.stringify(referenced));
      rmSync(alias);
      await fs.rmdir(nested);
      symlinkSync(alias, alias);
      const direct = join(scope, 'local_direct.json');
      writeFileSync(direct, JSON.stringify({ sessionId: 'local_direct', cwd: kept[0] }));
      const occupied = await runtime.execute({}, caller);
      assert.deepEqual(occupied.kept[WORKTREE_REFERENCED], kept, JSON.stringify(occupied));
      rmSync(direct);
      const loop = await runtime.execute({}, caller);
      assert.deepEqual(Object.entries(loop.kept).find(([key]) => key.includes('ELOOP'))?.[1], kept, JSON.stringify(loop));
      assert(existsSync(kept[0]));
      rmSync(peer);
      const retry = await runtime.execute({}, caller);
      assert.equal(retry.removed.length, 1);
      assert(!existsSync(kept[0]));
      console.log('PASS: 1 stalled checkout kept, 1 sibling removed, 1 retry removed, 0 readers left.');
    } finally {
      watcher.close();
      clearInterval(heartbeat);
      clearTimeout(guard);
      worker.mockRestore();
      lookup.mockRestore();
    }
    break archiveProof;
  }
  const pins = () => git(source, 'for-each-ref', '--format=%(objectname)', 'refs/hyperneo/kept/').toString().trim().split('\n').filter(Boolean).sort();
  const historyMarkers = () => app.db.getDatabase().prepare("SELECT key FROM work_cleanup_gone WHERE key GLOB 'history:*'").all();
  for (const adapter of adapters()) {
    const result = (await start.execute(
      {
        adapter: adapter.id,
        todoId: 'opening',
        place: { folder: source, name: 'Proof repo', machine },
        title: 'Proof',
        message: 'Synthetic start',
        model: adapter === codex ? 'proof-model' : 'sonnet',
        effort: 'medium',
      },
      caller
    )) as { ok: boolean; value?: unknown };
    assert(result.ok, JSON.stringify(result));
    const started = WorkStartedSchema.parse(result.value);
    const directory = adapter === codex ? codexDirectory : claudeDirectory;
    assert.equal(started.place.folder, source);
    assert(existsSync(directory));
    const noClaim = app.db.getDatabase().prepare('UPDATE work_started_sessions SET checkout = ? WHERE adapter = ? AND id = ?');
    if (adapter === claude) {
      const open = await archive.execute({ ref: started.ref }, caller) as { ok: boolean; reason?: string };
      assert(!open.ok && open.reason === 'unsupported', JSON.stringify(open));
      assert(existsSync(directory));
      const recordPath = join(scope, 'local_proof-worker.json');
      writeFileSync(recordPath, JSON.stringify({ ...JSON.parse(readFileSync(recordPath, 'utf8')), isArchived: true }));
      noClaim.run(null, started.ref.adapter, started.ref.id);
      const result = await archive.execute({ ref: started.ref }, caller) as { ok: boolean; value?: unknown };
      assert(result.ok, JSON.stringify(result));
      assert.equal(WorkArchivedSchema.parse(result.value).worktree?.removed, false);
      assert(existsSync(directory));
      sweepEvidence['no checkout claim'] = { worktree: WorkArchivedSchema.parse(result.value).worktree, exists: true };
      noClaim.run(directory, started.ref.adapter, started.ref.id);
      const backup = `${codexState}.backup`;
      renameSync(codexState, backup);
      try {
        const unreadable = await archive.execute({ ref: started.ref }, caller) as { ok: boolean; value?: unknown };
        assert(unreadable.ok, JSON.stringify(unreadable));
        const worktree = WorkArchivedSchema.parse(unreadable.value).worktree;
        assert.equal(worktree?.removed, false);
        assert.match(worktree?.reason ?? '', /Could not verify/);
        assert(existsSync(directory));
        sweepEvidence['unreadable Codex state'] = { worktree, exists: true };
      } finally {
        renameSync(backup, codexState);
      }
    }
    const history: string[] = [];
    if (adapter === claude) {
      assert(existsSync(join(directory, '.claude/settings.local.json')));
      git(source, 'tag', '-am', 'Annotated proof tag', 'proof-tag');
      const tag = git(source, 'rev-parse', 'proof-tag').toString().trim();
      git(source, 'push', 'origin', 'proof-tag');
      git(source, 'tag', '-d', 'proof-tag');
      git(directory, 'fetch', '--tags', 'origin', 'dev');
      git(source, 'tag', '-d', 'proof-tag');
      const admin = git(directory, 'rev-parse', '--absolute-git-dir').toString().trim();
      const fetchHead = join(admin, 'FETCH_HEAD');
      assert(readFileSync(fetchHead, 'utf8').includes(`${tag}\tnot-for-merge\t`));
      writeFileSync(join(admin, 'CLAUDE_BASE'), git(directory, 'rev-parse', 'HEAD'));
      const localHistory = git(directory, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'Local history').toString().trim();
      appendFileSync(fetchHead, `${localHistory}\t\tlocal history\n`);
      history.push(tag, localHistory);
    } else {
      finished.push(started.ref);
      const other = join(scope, 'local_other.json');
      for (const [state, record, reason] of [
        ['open Claude chat', JSON.stringify({ sessionId: 'local_other', originCwd: source, cwd: directory }), /open session/],
        ['unreadable Claude chat', '{broken', /Could not verify/],
      ] as const) {
        writeFileSync(other, record);
        const result = await archive.execute({ ref: started.ref }, caller) as { ok: boolean; value?: unknown };
        assert(result.ok, JSON.stringify(result));
        const worktree = WorkArchivedSchema.parse(result.value).worktree;
        sweepEvidence[state] = { worktree, exists: existsSync(directory) };
        assert.equal(worktree?.removed, false);
        assert.match(worktree?.reason ?? '', reason);
        assert(existsSync(directory));
      }
      rmSync(other);
      assert.deepEqual(codexDb.prepare('SELECT archived FROM threads').get(), { archived: 1 });
      assert.deepEqual(await codex.unarchive!(started.ref), { ok: true, value: { unarchived: true } });
      const swept = await runtime.execute({}, caller);
      sweepEvidence.reopened = { swept, exists: existsSync(directory) };
      assert.deepEqual(swept.kept['unreadable_codex-desktop'], [directory]);
      app.db.getDatabase().prepare("UPDATE work_started_sessions SET folder = NULL WHERE adapter = 'codex-desktop' AND id = 'previous-worker'").run();
      const confirmed = await runtime.execute({}, caller);
      sweepEvidence.confirmed = confirmed;
      assert.deepEqual(confirmed.kept.codex_not_archived, [directory], JSON.stringify(confirmed));
      assert(existsSync(directory), JSON.stringify(sweepEvidence));
      assert.deepEqual(codexDb.prepare('SELECT archived FROM threads').get(), { archived: 0 });
    }
    const worker = app.db
      .getDatabase()
      .prepare('SELECT folder FROM work_started_sessions WHERE adapter = ? AND id = ?')
      .get(started.ref.adapter, started.ref.id);
    const storedFolder = app.db
      .getDatabase()
      .prepare('UPDATE work_started_sessions SET folder = ? WHERE adapter = ? AND id = ?');
    storedFolder.run(unrelated, started.ref.adapter, started.ref.id);
    const wrongProject = await archive.execute({ ref: started.ref }, caller);
    assert(existsSync(directory));
    storedFolder.run(legacyPlace, started.ref.adapter, started.ref.id);
    const hiddenSessions = `${sessionsDir}.backup`;
    if (adapter === codex) renameSync(sessionsDir, hiddenSessions);
    if (adapter === claude) {
      codexDb.close();
      codexOpen = false;
      const checkpoint = new Database(codexState);
      checkpoint.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      checkpoint.close();
      rmSync(`${codexState}-wal`, { force: true });
      rmSync(`${codexState}-shm`, { force: true });
      writeFileSync(`${codexState}-wal`, 'uncheckpointed frames');
      chmodSync(codexHome, 0o555);
      try {
        await assert.rejects(checkOpenWorktreeSessions(directory, undefined, [codex]), /unable to open database file|readonly database/);
      } finally {
        chmodSync(codexHome, 0o755);
        rmSync(`${codexState}-wal`);
      }
      chmodSync(codexHome, 0o555);
      sweepEvidence['closed Codex state'] = {
        wal: existsSync(`${codexState}-wal`),
        shm: existsSync(`${codexState}-shm`),
      };
    }
    const archived = await archive.execute({ ref: started.ref }, caller).finally(() => {
      if (adapter === codex) renameSync(hiddenSessions, sessionsDir);
      chmodSync(codexHome, 0o755);
    });
    if (history.length && !existsSync(directory)) assert.deepEqual(pins(), [...history].sort());
    evidence.push({
      adapter: adapter.id,
      directory,
      execution: started.execution,
      worker,
      archived,
      wrongProject,
      exists: existsSync(directory),
    });
    if (history.length && !existsSync(directory)) {
      const [tag, commit] = history;
      git(source, 'push', 'origin', ':refs/tags/proof-tag');
      const tip = git(source, 'commit-tree', 'HEAD^{tree}', '-p', commit, '-m', 'Published tip').toString().trim();
      git(source, 'push', 'origin', `${tip}:refs/heads/history-proof`);
      await runtime.execute({}, caller);
      sweepEvidence.pinsAfterBranchPush = pins();
      assert.deepEqual(pins(), [tag]);
      assert.equal(historyMarkers().length, 1);

      git(source, 'push', 'origin', `${tag}:refs/tags/proof-tag`);
      await runtime.execute({}, caller);
      sweepEvidence.pinsAfterTagPush = pins();
      assert.deepEqual(pins(), []);
      sweepEvidence.markersAfterTagPush = historyMarkers();
      assert.deepEqual(historyMarkers(), []);
    }
  }
  for (const row of evidence) {
    assert.deepEqual(row.worker, { folder: row.directory });
    assert.equal(row.execution?.directory, row.directory);
    const wrongProject = row.wrongProject as { ok: boolean; value?: unknown };
    assert(wrongProject.ok, JSON.stringify(wrongProject));
    assert.match(
      WorkArchivedSchema.parse(wrongProject.value).worktree?.reason ?? '',
      /does not own/
    );
    const archived = row.archived as { ok: boolean; value?: unknown };
    assert(archived.ok, JSON.stringify(archived));
    assert.deepEqual(WorkArchivedSchema.parse(archived.value).worktree, {
      directory: row.directory,
      removed: true,
    });
    assert.equal(row.exists, false);
  }
  assert(existsSync(source));
  codexDb = new Database(codexState);
  codexOpen = true;
  app.sessionManager.setOperationRegistryProvider(() => registry);
  await transport.connect();
  const retention = [];
  for (const id of retentionCases) {
    const directory = join(codexWorktrees, 'proof-checkouts', id);
    git(source, 'worktree', 'add', '--quiet', '--detach', directory, 'HEAD');
    const draft = join(directory, 'draft.txt');
    if (id === 'dirty') {
      writeFileSync(draft, 'synthetic draft\n');
      writeFileSync(join(directory, '.gitignore'), 'staged\n');
      git(directory, 'add', '.gitignore');
      writeFileSync(join(directory, '.gitignore'), 'unstaged\n');
    } else if (id === 'unpushed') {
      git(directory, 'commit', '--allow-empty', '-qm', 'Unpublished change');
    } else {
      git(source, 'worktree', 'lock', '--reason', 'human lock', '--', directory);
    }
    const head = git(directory, 'rev-parse', 'HEAD').toString();
    const changes = git(directory, 'status', '--porcelain').toString();
    codexDb.prepare("INSERT INTO threads VALUES (?, '', '', '', ?, 'vscode', 0, ?, ?)")
      .run(id, directory, Date.now(), codexRollout);
    archiveFolders.set(id, directory);
    const ref = { adapter: codex.id, id };
    await app.db.gateway.call(workStartedSessionWrites, 'recordStarted', ref, directory, {
      startedBy: 'proof', machine, folder: source, checkout: directory, harness: codex.id,
    });
    const result = await hub.request<Result<WorkArchived>>('operation.invoke', { name: archive.name, input: { ref } });
    assert(result.ok, JSON.stringify(result));
    const receipt = WorkArchivedSchema.parse(result.value);
    assert.equal(receipt.archived, true);
    assert.equal(receipt.worktree?.removed, false);
    const reason = { dirty: /uncommitted/, unpushed: /unpushed/, locked: /locked/ }[id];
    assert.match(receipt.worktree?.reason ?? '', reason);
    assert(existsSync(directory));
    const nativeCleanup = spawnSync('git', ['worktree', 'remove', '--force', '--', directory], {
      cwd: source, encoding: 'utf8',
    });
    assert.equal(nativeCleanup.error, undefined);
    retention.push({
      id, lockedAtArchive: lockedAtArchive.get(id), nativeCleanupExitCode: nativeCleanup.status,
      nativeCleanupRefusedByLock: /locked work(?:ing )?tree/.test(nativeCleanup.stderr),
      headPreserved: existsSync(directory) && git(directory, 'rev-parse', 'HEAD').toString() === head,
      statusPreserved: existsSync(directory) && git(directory, 'status', '--porcelain').toString() === changes,
      humanLockPreserved: id !== 'locked' || nativeCleanup.stderr.includes('human lock'),
      draftPreserved: id !== 'dirty' || (existsSync(draft) && readFileSync(draft, 'utf8') === 'synthetic draft\n'),
    });
  }
  sweepEvidence.codexRetention = retention;
  assert.deepEqual(retention.map(({ id, ...observations }) => observations), retentionCases.map(() => ({
    lockedAtArchive: true, nativeCleanupExitCode: 128, nativeCleanupRefusedByLock: true,
    headPreserved: true, statusPreserved: true, humanLockPreserved: true, draftPreserved: true,
  })));
  const failures = [];
  const failureCases = ['busy', 'rpc-error', 'human-lock', 'lost-reply'] as const;
  for (const id of failureCases) {
    const directory = join(codexWorktrees, 'proof-checkouts', id);
    git(source, 'worktree', 'add', '--quiet', '--detach', directory, 'HEAD');
    if (id === 'human-lock') git(source, 'worktree', 'lock', '--reason', 'human lock', '--', directory);
    const activeWriter = id === 'busy' || id === 'human-lock';
    archiveFailures.set(id, id === 'lost-reply'
      ? new Error('The Codex app-server closed the connection.')
      : new CodexRequestError('Native archive error', activeWriter
        ? { code: -32600, message: `thread ${id} already has an active writer` }
        : { code: -32603, message: 'Archive failed' }));
    archiveFolders.set(id, directory);
    codexDb.prepare("INSERT INTO threads VALUES (?, '', '', '', ?, 'vscode', 0, ?, ?)")
      .run(id, directory, Date.now(), codexRollout);
    const result = await hub.request<Result<WorkArchived>>('operation.invoke', {
      name: archive.name, input: { ref: { adapter: codex.id, id } },
    });
    failures.push({
      id, rejection: result.ok ? null : result.reason, lockedAtArchive: lockedAtArchive.get(id),
      lock: worktreeEntry(directory).match(/^locked (.+)$/m)?.[1] ?? null,
      active: codexDb.prepare('SELECT archived FROM threads WHERE id = ?').get(id)?.archived === 0,
    });
  }
  sweepEvidence.codexArchiveFailures = failures;
  assert.deepEqual(failures, [
    { id: 'busy', rejection: 'busy', lockedAtArchive: true, lock: null, active: true },
    { id: 'rpc-error', rejection: 'unreachable', lockedAtArchive: true, lock: null, active: true },
    { id: 'human-lock', rejection: 'busy', lockedAtArchive: true, lock: 'human lock', active: true },
    { id: 'lost-reply', rejection: 'unreachable', lockedAtArchive: true,
      lock: 'HyperNeo retained this worktree during Codex archive', active: true },
  ]);
  const releaseSince = Date.now() - 1_000;
  const releaseCaller = { source: 'internal', principal: NEO_TODO_RELEASE_PRINCIPAL, releaseSince } as const;
  const releases = [];
  for (const id of ['late-input', 'related-refusal']) {
    const directory = join(codexWorktrees, 'proof-checkouts', id);
    const rollout = join(run, `${id}.jsonl`);
    git(source, 'worktree', 'add', '--quiet', '--detach', directory, 'HEAD');
    writeFileSync(rollout, id === 'late-input' ? `${JSON.stringify({
      type: 'response_item', timestamp: new Date().toISOString(),
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Keep working' }] },
    })}\n` : `${JSON.stringify({ type: 'session_meta', timestamp: new Date(releaseSince - 1).toISOString() })}\n`);
    codexDb.prepare("INSERT INTO threads VALUES (?, '', '', '', ?, 'vscode', 0, ?, ?)")
      .run(id, directory, Date.now(), rollout);
    archiveFolders.set(id, directory);
    const ref = { adapter: codex.id, id };
    await app.db.gateway.call(workStartedSessionWrites, 'recordStarted', ref, directory, {
      startedBy: 'proof', machine, folder: source, checkout: directory, harness: codex.id,
    });
    if (id === 'related-refusal') {
      const reviewId = 'guardian-review';
      const rolloutPath = join(run, `${reviewId}.jsonl`);
      writeFileSync(rolloutPath, [
        { type: 'session_meta', payload: { thread_source: 'guardian_review', parent_thread_id: id } },
        { type: 'event_msg', payload: { type: 'task_complete' } },
      ].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
      approvalReviews.push({ id: reviewId, rolloutPath });
      archiveFolders.set(reviewId, directory);
      archiveFailures.set(reviewId, new CodexRequestError('Native archive error', {
        code: -32600, message: `thread ${reviewId} already has an active writer`,
      }));
    }
    const result = await archive.execute({ ref }, releaseCaller) as Result<WorkArchived>;
    releases.push({
      id, rejection: result.ok ? null : result.reason, sent: lockedAtArchive.has(id),
      locked: /^locked\b/m.test(worktreeEntry(directory)),
      archived: codexDb.prepare('SELECT archived FROM threads WHERE id = ?').get(id)?.archived === 1,
    });
  }
  sweepEvidence.codexReleaseFailures = releases;
  assert.deepEqual(releases, [
    { id: 'late-input', rejection: 'human_input', sent: false, locked: false, archived: false },
    { id: 'related-refusal', rejection: 'busy', sent: true, locked: true, archived: true },
  ]);
  assert.equal(lockedAtArchive.get('guardian-review'), true);
  const recovered = archiveFolders.get('dirty')!;
  const unpublished = archiveFolders.get('unpushed')!;
  const manual = archiveFolders.get('locked')!;
  git(recovered, 'reset', '--hard', 'HEAD');
  rmSync(join(recovered, 'draft.txt'));
  const unpublishedHead = git(unpublished, 'rev-parse', 'HEAD').toString().trim();
  git(unpublished, 'reset', '--hard', 'origin/dev');
  const lock = worktreeEntry(recovered).split('\n').find((line) => line.startsWith('locked '));
  assert.equal(lock, 'locked HyperNeo retained this worktree during Codex archive');

  const ignored = join(recovered, 'ignored.local');
  writeFileSync(ignored, 'ignored draft');
  await runtime.execute({}, caller);
  assert.equal(readFileSync(ignored, 'utf8'), 'ignored draft');
  rmSync(ignored);
  const descriptor = openSync(join(recovered, '.gitignore'), 'r');
  try {
    await runtime.execute({}, caller);
    assert(existsSync(recovered));
    assert(worktreeEntry(recovered).includes(lock));
  } finally {
    closeSync(descriptor);
  }

  mkdirSync(join(recovered, '.claude'));
  const { HYPERNEO_WORKTREES, HYPERNEO_BUILDS } = workerWorkEnvironment(recovered);
  writeFileSync(join(recovered, '.claude/settings.local.json'), JSON.stringify({ env: { HYPERNEO_WORKTREES, HYPERNEO_BUILDS } }));
  process.env.VERIFY_REAL_GIT = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  process.env.VERIFY_REFUSE_REMOVAL = recovered;
  const gitWrapper = join(run, 'bin/git');
  writeFileSync(gitWrapper, [
    '#!/bin/sh',
    'if [ "$1 $2 $3" = "worktree move --" ] && [ "$4" = "$VERIFY_REFUSE_REMOVAL" ]; then',
    '  echo "synthetic worktree move refusal" >&2; exit 74',
    'fi',
    'exec "$VERIFY_REAL_GIT" "$@"',
  ].join('\n'), { mode: 0o755 });
  try {
    const refused = await runtime.execute({}, caller);
    sweepEvidence.retainedRemovalRefused = refused;
    assert(JSON.stringify(refused).includes('synthetic worktree move refusal'), JSON.stringify(refused));
    assert(worktreeEntry(recovered).includes(lock));
  } finally {
    rmSync(gitWrapper);
    delete process.env.VERIFY_REAL_GIT;
    delete process.env.VERIFY_REFUSE_REMOVAL;
  }
  const after = await runtime.execute({}, caller);
  sweepEvidence.retainedRecheck = after;
  assert(!existsSync(recovered), JSON.stringify(after));
  assert.equal(worktreeEntry(recovered), '');
  assert(existsSync(unpublished));
  assert(worktreeEntry(unpublished).includes(lock));
  assert(worktreeEntry(manual).includes('locked human lock'));

  git(source, 'push', '-q', 'origin', `${unpublishedHead}:refs/heads/published-later`);
  const published = await runtime.execute({}, caller);
  sweepEvidence.retainedPublished = published;
  assert(!existsSync(unpublished), JSON.stringify(published));
  assert.equal(worktreeEntry(unpublished), '');
  console.log('PASS: sweeps reclaimed 2 retained worktrees and preserved the ignored draft, open file, unpublished history, and human lock until eligible.');
  const metadataCases = [];
  for (const id of ['moved-repository', 'plain-folder', 'invalid-lock']) {
    const directory = join(codexWorktrees, 'proof-checkouts', id);
    if (id === 'moved-repository') {
      const repository = join(run, 'soon-to-move');
      git(run, 'init', '-q', repository);
      git(repository, '-c', 'user.name=Proof', '-c', 'user.email=proof@example.com',
        'commit', '--allow-empty', '-qm', 'Synthetic repository');
      git(repository, 'worktree', 'add', '--quiet', '--detach', directory, 'HEAD');
      renameSync(repository, join(run, 'moved'));
    } else if (id === 'plain-folder') {
      mkdirSync(directory);
    } else {
      git(source, 'worktree', 'add', '--quiet', '--detach', directory, 'HEAD');
      const gitDir = git(directory, 'rev-parse', '--absolute-git-dir').toString().trim();
      mkdirSync(join(gitDir, 'locked'));
    }
    const draft = join(directory, 'draft.txt');
    writeFileSync(draft, 'synthetic draft\n');
    archiveFolders.set(id, directory);
    codexDb.prepare("INSERT INTO threads VALUES (?, '', '', '', ?, 'vscode', 0, ?, ?)")
      .run(id, directory, Date.now(), codexRollout);
    const result = await hub.request<Result<WorkArchived>>('operation.invoke', {
      name: archive.name, input: { ref: { adapter: codex.id, id } },
    });
    metadataCases.push({
      id, outcome: result.ok ? 'ok' : result.reason, sent: lockedAtArchive.has(id),
      archived: codexDb.prepare('SELECT archived FROM threads WHERE id = ?').get(id)?.archived === 1,
      removed: result.ok ? result.value.worktree?.removed : null,
      draftPreserved: existsSync(draft) && readFileSync(draft, 'utf8') === 'synthetic draft\n',
    });
  }
  sweepEvidence.codexArchiveGitMetadata = metadataCases;
  assert.deepEqual(metadataCases, [
    { id: 'moved-repository', outcome: 'ok', sent: true, archived: true, removed: false, draftPreserved: true },
    { id: 'plain-folder', outcome: 'ok', sent: true, archived: true, removed: false, draftPreserved: true },
    { id: 'invalid-lock', outcome: 'unreachable', sent: false, archived: false, removed: null, draftPreserved: true },
  ]);
  sweepEvidence.loggedRemovals = removals;
  assert.equal(removals.length, 4);
  for (const { directory } of evidence)
    assert(removals.some((message) => message.includes(directory) && message.includes('verified published Desktop worktree')));
  console.log(
    'PASS: logged 2 released Desktop worktrees, kept 3 Codex worktrees, and checked 6 archive failures and 3 Git metadata cases.'
  );
  await verifyTrackedRecovery();
} finally {
  mkdirSync(join(run, 'evidence'), { recursive: true });
  writeFileSync(
    join(run, 'evidence/desktop-worktree-ownership.json'),
    JSON.stringify(evidence, null, 2)
  );
  writeFileSync(
    join(run, 'evidence/desktop-reopened-worker.json'),
    JSON.stringify(sweepEvidence, null, 2)
  );
  unsubscribeLogs();
  configureLogger(loggerConfig);
  await transport.close();
  if (codexOpen) codexDb.close();
  await app.cleanup();
}
