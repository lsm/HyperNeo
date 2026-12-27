import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { claudeTranscriptPath } from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { recordWorkArchived, recordWorkerStarted } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const run = resolve(process.argv.at(-1)!);
const home = join(run, 'home');
const data = join(run, 'data');
const evidence = join(run, 'evidence');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, home);
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
mkdirSync(evidence);
writeFileSync(join(run, 'bin/claude'), "#!/bin/sh\nprintf '[]\\n'\n", { mode: 0o700 });

const source = join(run, 'source');
const origin = join(run, 'origin.git');
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
git(run, 'init', '-q', '-b', 'dev', source);
const imported = spawnSync('git', ['fast-import', '--quiet'], {
  cwd: source,
  input: 'commit refs/heads/dev\ncommitter Proof <proof@example.com> 1700000000 +0000\ndata 7\nfixture\n\ndone\n',
  encoding: 'utf8',
});
assert.equal(imported.status, 0, imported.stderr);
git(run, 'init', '-q', '--bare', '-b', 'dev', origin);
git(source, 'remote', 'add', 'origin', origin);
git(source, 'push', '-qu', 'origin', 'dev');

const codexHome = join(home, '.codex');
const eligible = join(codexHome, 'worktrees/eligible/source');
const occupied = join(codexHome, 'worktrees/occupied/source');
const outside = `${eligible}-sibling`;
const alias = join(run, 'occupied-alias');
const rollout = join(run, 'rollout.jsonl');
writeFileSync(rollout, '');
mkdirSync(outside, { recursive: true });
const codex = new Database(join(codexHome, 'state_5.sqlite'));
try {
  codex.exec(`CREATE TABLE projects (id TEXT, name TEXT, updated_at_ms INTEGER);
    CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT);
    CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT, first_user_message TEXT,
      cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT)`);
  for (const [id, folder] of Object.entries({ eligible, occupied })) {
    git(source, 'worktree', 'add', '-q', '--detach', folder, 'HEAD');
    git(source, 'worktree', 'lock', '--reason', 'HyperNeo retained this worktree during Codex archive', '--', folder);
    codex.prepare("INSERT INTO threads VALUES (?, '', '', '', ?, 'vscode', 1, ?, ?)").run(id, folder, Date.now(), rollout);
  }
} finally {
  codex.close();
}
mkdirSync(join(occupied, 'nested'));
symlinkSync(occupied, alias);

const app = await createDaemonApp({
  config: { ...getConfig({ host: '127.0.0.1', port: 0, dbPath: join(data, 'daemon.db'), workspaceRoot: home }), disableGoalProcessing: true },
  verbose: false,
});
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  assert(app.server.port > 0 && app.server.port !== 8399);
  const db = app.db.getDatabase();
  const root = `neo:${crypto.randomUUID()}`;
  const todos = new NeoAskTodoRepository(db);
  const sessions = new NeoTodoSessionRepository(db);
  const matter = todos.openMatter({ id: 'scope', sessionId: root, projectId: null, originMessageId: null,
    title: 'Sweep proof', request: 'Reclaim archived worktrees', createdAt: Date.now() });
  for (const [id, checkout] of Object.entries({ eligible, occupied })) {
    const ref = { adapter: 'codex-desktop', id };
    recordWorkerStarted(db, ref, { startedBy: root, machine: hostname(), folder: source, checkout, harness: ref.adapter });
    recordWorkArchived(db, ref, 'fixture');
    db.prepare('INSERT INTO work_cleanup_gone (key, gone_at) VALUES (?, ?)').run(`keep:${checkout}`, Date.now());
  }

  const projects = join(home, '.claude/projects');
  const blocked = (key: string, folder: string) => {
    const ref = { adapter: 'claude-code', id: crypto.randomUUID() };
    const todo = todos.addTodo(key, matter.id, { title: key, doneWhen: 'Done', instruction: null, named: null, check: null }, Date.now());
    sessions.create(key, { verb: 'start', adapter: ref.adapter, place: { machine: hostname(), folder, name: 'fixture' } });
    sessions.recordRef(key, ref);
    todos.updateTodo(todo, { state: 'blocked' }, Date.now());
    const worker = (machine: string) => recordWorkerStarted(db, ref, { startedBy: root, machine, folder, harness: ref.adapter });
    worker(hostname());
    const transcript = claudeTranscriptPath(projects, { cwd: folder, cliSessionId: ref.id })!;
    mkdirSync(dirname(transcript), { recursive: true });
    return {
      ref,
      worker,
      write: (cwd: string, sessionId = ref.id) => writeFileSync(transcript,
        `${JSON.stringify({ type: 'user', sessionId, cwd, message: { role: 'user', content: 'Fixture' } })}\n`),
    };
  };
  const peer = blocked('outside', outside);
  blocked('nested', join(alias, 'nested')).write(join(occupied, 'nested'));
  const rpc = async (name: string, input: object, file: string) => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, 'rpc.ts'), name, JSON.stringify(input)], {
      env: { ...process.env, VERIFY_PORT: String(app.server.port) }, stdout: 'pipe', stderr: 'inherit',
    });
    const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    assert.equal(code, 0, output);
    writeFileSync(join(evidence, `${file}.json`), output);
    return JSON.parse(output).reply;
  };
  const status = await rpc('work.status', { ref: peer.ref }, 'status');
  assert.equal(status.ok, false, JSON.stringify(status));
  assert.equal(status.reason, 'unreachable', JSON.stringify(status));
  const sweep = (name: string) => rpc('work.cleanup.sweep', {}, name);
  const expectGlobalKeep = async (name: string) => {
    const reply = await sweep(name);
    assert.equal(reply.removed.length, 0, JSON.stringify(reply));
    assert(reply.kept['unreadable_claude-code']?.includes(eligible) && reply.kept['unreadable_claude-code'].includes(occupied), JSON.stringify(reply));
    assert(existsSync(eligible) && existsSync(occupied));
    console.log(`${name}: removed=0 protected=2`);
  };
  await expectGlobalKeep('missing-transcript');
  peer.write(join(occupied, 'nested'));
  await expectGlobalKeep('different-directory');
  peer.write(outside, crypto.randomUUID());
  await expectGlobalKeep('different-session');
  peer.write(outside);
  peer.worker('another-machine');
  await expectGlobalKeep('different-machine');
  peer.worker(hostname());
  const moveWorker = db.prepare('UPDATE work_started_sessions SET adapter = ? WHERE adapter = ? AND id = ?');
  moveWorker.run('claude-desktop', 'claude-code', peer.ref.id);
  await expectGlobalKeep('different-adapter');
  moveWorker.run('claude-code', 'claude-desktop', peer.ref.id);
  const config = git(eligible, 'rev-parse', '--path-format=absolute', '--git-path', 'codex-archive.config');
  const hash = createHash('sha1').update(eligible).digest('hex');
  const id = hash + '/' + crypto.randomUUID();
  const archive = 'refs/codex/archives/' + id;
  const snapshot = 'refs/codex/snapshots/' + hash;
  git(source, 'update-ref', archive, 'HEAD');
  git(source, 'symbolic-ref', snapshot, archive);
  const setId = (value: string) => git(eligible, 'config', '--file', config, 'codex.archiveid', value);
  setId(createHash('sha1').update(occupied).digest('hex') + '/' + crypto.randomUUID());
  assert.equal((await sweep('wrong-checkout')).removed.length, 0);
  setId(id);
  git(eligible, 'config', '--file', config, '--add', 'codex.archiveid', id);
  assert.equal((await sweep('duplicate')).removed.length, 0);
  git(eligible, 'config', '--file', config, '--replace-all', 'codex.archiveid', id);
  const reply = await sweep('verified');
  assert(!existsSync(config));
  assert.equal(git(source, 'rev-parse', snapshot + '^{commit}'), git(source, 'rev-parse', 'HEAD'));
  assert.deepEqual(reply.removed.map(({ directory }: { directory: string }) => directory), [eligible], JSON.stringify(reply));
  assert(reply.kept['live_todo_claude-code']?.includes(occupied), JSON.stringify(reply));
  assert(!existsSync(eligible) && existsSync(occupied));
  const registrations = git(source, 'worktree', 'list', '--porcelain');
  assert(!registrations.split('\n').includes(`worktree ${eligible}`));
  assert(registrations.split('\n').includes(`worktree ${occupied}`));
  assert.equal(git(source, 'rev-parse', 'dev'), git(source, 'rev-parse', 'origin/dev'));
  console.log('verified: removed=1 protected=1');
} finally {
  await app.cleanup();
}
