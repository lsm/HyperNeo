import { hostname } from 'node:os';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { claudeTranscriptPath } from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { recordStartedWork, recordWorkerStarted, recordWorkArchived } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
const alias = join(run, 'alias');
symlinkSync(run, alias);
const source = join(alias, 'source');
mkdirSync(source);
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
git(source, 'init', '-q', '-b', 'dev');
const imported = spawnSync('git', ['fast-import', '--quiet'], { cwd: source, encoding: 'utf8',
  input: 'commit refs/heads/dev\ncommitter Proof <proof@example.com> 1700000000 +0000\ndata 7\nfixture\n\ndone\n' });
assert.equal(imported.status, 0, imported.stderr);
git(run, 'init', '-q', '--bare', '-b', 'dev', join(run, 'origin.git'));
git(source, 'remote', 'add', 'origin', join(run, 'origin.git'));
git(source, 'push', '-qu', 'origin', 'dev');
writeFileSync(join(run, "bin/claude"), "#!/bin/sh\necho '[]'\n", { mode: 0o700 });
const app = await createDaemonApp({ config: { ...getConfig({ host: '127.0.0.1', port: 0,
  dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'home') }), disableGoalProcessing: true }, verbose: false });
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const raw = app.db.getDatabase();
  const root = `neo:${crypto.randomUUID()}`;
  const todos = new NeoAskTodoRepository(raw);
  const sessions = new NeoTodoSessionRepository(raw);
  const ask = todos.openMatter({ id: 'retry', sessionId: root, projectId: null, originMessageId: null,
    title: 'Retry', request: 'Retry cleanup', createdAt: Date.now() });
  const records = join(run, 'home/Library/Application Support/Claude/claude-code-sessions/account/scope');
  mkdirSync(records, { recursive: true });
  const tree = (key: string) => join(source, '.claude/worktrees', key);
  const draft = join(run, 'draft.txt');
  writeFileSync(draft, 'keep');
  for (const key of ['saved', 'parent', 'legacy', 'locked', 'conflict', 'occupied', 'removed', 'reused', 'dirty', 'peer']) {
    const cliSessionId = crypto.randomUUID();
    const adapter = key === 'peer' ? 'claude-code' : 'claude-desktop';
    const ref = { adapter, id: key === 'peer' ? cliSessionId : 'local_' + cliSessionId };
    const todo = todos.addTodo(key, ask.id, { title: key, doneWhen: 'Done', instruction: null, named: null, check: null }, Date.now());
    sessions.create(key, { verb: 'start', adapter, place: { machine: hostname(), folder: source, name: 'source' } });
    sessions.recordRef(key, ref);
    if (key === 'peer') {
      const cwd = tree('occupied');
      recordWorkerStarted(raw, ref, { startedBy: root, machine: hostname(), folder: cwd, harness: adapter });
      const transcript = claudeTranscriptPath(join(run, 'home/.claude/projects'), { cliSessionId, cwd })!;
      mkdirSync(dirname(transcript), { recursive: true });
      writeFileSync(transcript, `${JSON.stringify({ type: 'user', sessionId: cliSessionId, cwd })}\n`);
      todos.updateTodo(todo, { state: 'blocked' }, Date.now());
      continue;
    }
    const cwd = tree(key);
    git(source, 'worktree', 'add', '-q', '--detach', cwd, 'HEAD');
    const finishedAt = Date.now();
    const transcript = claudeTranscriptPath(join(run, 'home/.claude/projects'), { cliSessionId, cwd })!;
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, `${JSON.stringify({
      type: 'user', uuid: crypto.randomUUID(), sessionId: cliSessionId, cwd,
      timestamp: new Date(finishedAt - 1).toISOString(),
      message: { role: 'user', content: 'Synthetic input' },
    })}\n`);
    todos.updateTodo(todo, { state: 'done', finishedAt }, finishedAt);
    if (key === 'locked') git(source, 'worktree', 'lock', cwd);
    writeFileSync(join(records, ref.id + '.json'), JSON.stringify({ sessionId: ref.id, cliSessionId, cwd, originCwd: source, title: key, isArchived: true }));
    if (key === 'dirty') symlinkSync(draft, join(cwd, 'draft'));
    if (key === 'saved') raw.prepare('INSERT INTO work_cleanup_gone (key, gone_at) VALUES (?, ?)').run(`keep:${cwd}`, Date.now());
    if (key === 'legacy' || key === 'removed' || key === 'dirty') {
      recordStartedWork(raw, ref, Date.now(), false, true);
      sessions.recordReleased(key, { ok: true, value: { archived: true, worktree: { directory: key === 'removed' ? realpathSync(cwd) : tree('previous'), removed: true } } });
    } else {
      recordWorkerStarted(raw, ref, { startedBy: root, machine: hostname(), folder: key === 'parent' ? source : cwd,
        ...(key === 'parent' ? {} : { checkout: key === 'conflict' ? tree('previous') : cwd }), harness: adapter, released: true });
      recordWorkArchived(raw, ref, 'fixture');
      if (key === 'reused') sessions.recordReleased(key, { ok: true, value: { archived: true, worktree: { directory: realpathSync(cwd), removed: true } } });
    }
  }
  const sweep = async (file: string) => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, 'rpc.ts'), 'work.cleanup.sweep', '{}'], {
      env: { ...process.env, VERIFY_PORT: String(app.server.port) }, stdout: 'pipe', stderr: 'inherit',
    });
    const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    assert.equal(code, 0, output);
    writeFileSync(join(run, 'evidence', file), output);
    const { reply } = JSON.parse(output);
    console.log(reply);
    return reply;
  };
  const reply = await sweep('sweep.json');
  assert.equal(reply.removed.length, 3);
  for (const key of ['saved', 'parent', 'legacy']) assert(!existsSync(tree(key)), key);
  for (const key of ['locked', 'conflict', 'occupied', 'removed', 'reused', 'dirty']) assert(existsSync(tree(key)), key);
  assert(reply.kept.checkout_mismatch.includes(tree('conflict')));
  assert(reply.kept.checkout_mismatch.includes(tree('removed')));
  assert(reply.kept.checkout_mismatch.includes(tree('reused')));
  assert(reply.kept['live_todo_claude-code'].includes(tree('occupied')));
  assert.equal(readFileSync(join(tree('dirty'), 'draft'), 'utf8'), 'keep');
  assert(reply.kept['The worktree is locked; kept.'].includes(tree('locked')));
  renameSync(join(tree('dirty'), 'draft'), join(run, 'saved-draft'));
  const retry = await sweep('retry.json');
  assert.deepEqual(retry.removed.map(({ directory }: { directory: string }) => directory), [tree('dirty')]);
  assert(!existsSync(tree('dirty')));
  assert.equal(readFileSync(join(run, 'saved-draft'), 'utf8'), 'keep');
  assert.equal(git(source, 'rev-parse', 'dev'), git(source, 'rev-parse', 'origin/dev'));
} finally {
  await app.cleanup();
}
