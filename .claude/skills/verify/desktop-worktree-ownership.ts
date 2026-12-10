import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createClaudeDesktopAdapter } from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import { createCodexDesktopAdapter } from '../../../packages/daemon/src/lib/drivers/codex-desktop-adapter.ts';
import {
  WorkArchivedSchema,
  WorkStartedSchema,
} from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createWorkVerbOperations } from '../../../packages/daemon/src/lib/drivers/work-operations.ts';
import { createNeoSessionArchiveOperation } from '../../../packages/daemon/src/lib/neo/session-archive-operation.ts';
import { createOperationRegistry } from '../../../packages/daemon/src/lib/operations/registry.ts';
import type { FamilyOperationContext } from '../../../packages/daemon/src/lib/rpc-handlers/family-operations/context.ts';
import { createWorkCleanupRuntime } from '../../../packages/daemon/src/lib/work-cleanup/runtime.ts';
import { spawnProcess } from '../../../packages/daemon/src/lib/runtime-spawn/index.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { workStartedSessionWrites } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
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
writeFileSync(join(source, '.gitignore'), '/.claude/\n');
git(source, 'add', '.gitignore');
git(source, 'commit', '-qm', 'published');
git(source, 'remote', 'add', 'origin', origin);
git(source, 'push', '-qu', 'origin', 'dev');

const codexState = join(run, 'codex.sqlite');
const codexDb = new Database(codexState);
codexDb.exec(`CREATE TABLE projects (id TEXT, name TEXT, updated_at_ms INTEGER);
  CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT);
  CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT, first_user_message TEXT,
    cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT)`);
const codexRollout = join(run, 'rollout.jsonl');
writeFileSync(codexRollout, '');
let codexDirectory = '';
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
    if (method === 'thread/archive')
      codexDb.prepare('UPDATE threads SET archived = 1 WHERE id = ?').run(String(params.threadId));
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
  worktreesDir: join(run, 'codex-worktrees'),
  spawn: spawnProcess,
  appServer: codexServer,
  bootstrapServer: codexServer,
  prepareDesktopProject: async () => 'project-proof',
  startDesktopTurn: async () => 'turn-proof',
});
const claudeDirectory = join(source, '.claude/worktrees/neo-proof-wo');
const projectsDir = join(run, 'claude-projects');
const sessionsDir = join(run, 'claude-sessions');
const claude = createClaudeDesktopAdapter({
  ...placement,
  projectsDir,
  sessionsDir,
  liveSessions: async () => [],
  archiveInApp: async () => ({ ok: true, value: { archived: true } }),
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
      const scope = join(sessionsDir, 'account', 'scope');
      mkdirSync(scope, { recursive: true });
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
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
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
  const archive = createNeoSessionArchiveOperation({ ...deps, db: app.db });
  const caller = { source: 'rpc', principal: 'local' } as const;
  for (const adapter of adapters()) {
    const result = (await start.execute(
      {
        adapter: adapter.id,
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
    if (adapter === claude) assert(existsSync(join(directory, '.claude/settings.local.json')));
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
    const archived = await archive.execute({ ref: started.ref }, caller);
    evidence.push({
      adapter: adapter.id,
      directory,
      execution: started.execution,
      worker,
      archived,
      wrongProject,
      exists: existsSync(directory),
    });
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
      removed: false,
      reason: 'Exclusive ownership could not be established; kept.',
    });
    assert.equal(row.exists, true);
  }
  const ref = { adapter: codex.id, id: 'codex-proof' };
  codexDb.prepare('UPDATE threads SET archived = 0 WHERE id = ?').run(ref.id);
  const registry = createOperationRegistry([...verbs, archive]);
  const runtime = createWorkCleanupRuntime({
    deps: {
      db: app.db,
      config,
      jobProcessor: { register: () => {} },
      sessionManager: { getOperationRegistry: () => registry },
    },
    neoPacks: () => [{ finishedWorktreeOwners: async () => [ref] }],
  } as unknown as FamilyOperationContext);
  const swept = await runtime.execute({}, caller);
  sweepEvidence.reopened = { swept, exists: existsSync(codexDirectory) };
  assert(existsSync(codexDirectory), JSON.stringify(sweepEvidence));
  assert.deepEqual(codexDb.prepare('SELECT archived FROM threads WHERE id = ?').get(ref.id), {
    archived: 0,
  });

  codexDb.prepare('UPDATE threads SET archived = 1 WHERE id = ?').run(ref.id);
  const retry = await runtime.execute({}, caller);
  sweepEvidence.archived = { retry, exists: existsSync(codexDirectory) };
  assert(existsSync(codexDirectory), JSON.stringify(sweepEvidence));
  console.log(
    'PASS: the sweep kept the Desktop checkout while its worker was reopened and after an explicit archive.'
  );

  assert(existsSync(source));
  console.log(
    'PASS: both Desktop adapters recorded new worktree paths. Archive kept both worktrees for unproven exclusive ownership, not for the Claude settings file, and refused unrelated ownership.'
  );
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
  codexDb.close();
  await app.cleanup();
}
