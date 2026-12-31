import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import type { Result, WorkArchived, WorkDetail, WorkRef, WorkStarted } from '../../../packages/daemon/src/lib/drivers/types.ts';
import { createDriverSession } from '../../../packages/daemon/src/lib/rpc-handlers/family-operations/drivers.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { recordWorkerStarted } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
process.env.GIT_ALLOW_PROTOCOL = 'file';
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
writeFileSync(cli, `#!/usr/bin/env bun\nprocess.argv.push('--production-version'); await import(${JSON.stringify(fixture)});\n`, { mode: 0o700 });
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
const record = (ref: WorkRef, checkout: string, todoId?: string) =>
  recordWorkerStarted(raw, ref, { startedBy: 'proof', todoId, machine: hostname(), folder: source, checkout, harness: ref.adapter });
const start = async (title: string) => {
  const id = await createDriverSession(app.sessionManager, source, title);
  const tree = app.db.getSession(id)?.worktree;
  assert(tree);
  const ref = { adapter: 'hyperneo', id };
  record(ref, tree.worktreePath);
  return { ref, directory: tree.worktreePath };
};
const archive = async (key: string, ref: WorkRef) => {
  const result = await rpc<Result<WorkArchived>>('neo.session.archive', { ref });
  evidence[key] = result;
  return result;
};
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);

  const clean = await start('Clean managed worker');
  assert.equal(git(clean.directory, 'status', '--porcelain', '--ignored'), '');
  const released = await archive('hyperneo', clean.ref);

  const copilot = await rpc<Result<WorkStarted>>('work.start', {
    adapter: 'copilot-cli',
    place: { machine: hostname(), folder: source, name: 'Synthetic project' },
    title: 'Clean Copilot worker',
    model: 'synthetic-effort-model',
    effort: 'medium',
    message: 'settled',
  });
  assert(copilot.ok && copilot.value.checkout, JSON.stringify(copilot));
  const { ref: copilotRef, checkout: copilotCheckout, receipt } = copilot.value;
  const detail = await rpc<Result<WorkDetail>>('work.status', { ref: copilotRef, receipt });
  assert(detail.ok && detail.value.status === 'done', JSON.stringify(detail));
  unlinkSync(join(copilotCheckout, 'calls.jsonl'));
  assert.equal(git(copilotCheckout, 'status', '--porcelain', '--ignored'), '');
  const copilotReleased = await archive('copilot', copilotRef);

  const replacement = await start('Replaced checkout');
  const moved = join(run, 'original-checkout');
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
  console.log('PASS: 3 worktrees removed, including 1 after closing its file, 4 worktrees retained, 1 human chat stayed open.');
} finally {
  await app.cleanup();
  mkdirSync(join(run, 'evidence'), { recursive: true });
  writeFileSync(join(run, 'evidence/worker-checkout-identity.json'), JSON.stringify(evidence, null, 2));
}
