import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { claudeTranscriptPath } from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import { CLAUDE_DESKTOP_SESSIONS } from '../../../packages/daemon/src/lib/rpc-handlers/family-operations/drivers.ts';
import { workerWorkKey } from '../../../packages/daemon/src/lib/work-locations.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { workStartedSessionWrites } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';

const run = process.argv.at(-1)!;
const home = join(run, 'home');
const data = join(run, 'data');
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, home);
assert.equal(process.env.HYPERNEO_DATA_DIR, data);
assert(CLAUDE_DESKTOP_SESSIONS.startsWith(home + '/'));

const source = join(run, 'source');
const remote = join(run, 'remote.git');
const settings = '.claude/settings.local.json';
const baseline = { permissions: { allow: ['Read'] } };
const committed = JSON.stringify(baseline, null, 2) + '\n';
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
  cwd, encoding: 'utf8', env: { ...process.env,
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  },
});
mkdirSync(join(source, '.claude'), { recursive: true });
git(run, 'init', '-q', '--bare', '-b', 'dev', remote);
git(source, 'init', '-q', '-b', 'dev');
writeFileSync(join(source, settings), committed);
writeFileSync(join(source, '.gitignore'), '/build.bin\n');
git(source, 'add', '--', settings, '.gitignore');
git(source, 'commit', '-qm', 'Publish settings');
git(source, 'remote', 'add', 'origin', remote);
git(source, 'push', '-q', 'origin', 'dev');
writeFileSync(join(run, 'bin/claude'), "#!/bin/sh\necho '[]'\n", { mode: 0o700 });

const scope = join(CLAUDE_DESKTOP_SESSIONS, 'fixture-account', 'fixture-org');
mkdirSync(scope, { recursive: true });
const app = await createDaemonApp({ config: { ...getConfig({ host: '127.0.0.1', port: 0,
  dbPath: join(data, 'daemon.db'), workspaceRoot: source }), disableGoalProcessing: true }, verbose: false });
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const raw = app.db.getDatabase();
  const todos = new NeoAskTodoRepository(raw);
  const bindings = new NeoTodoSessionRepository(raw);
  const finishedAt = Date.now() - 1_000;
  const matter = todos.openMatter({ id: 'legacy-settings', sessionId: 'fixture', projectId: null,
    sourcePlan: null, originMessageId: null, title: 'Release workers', request: 'Cleanup', createdAt: finishedAt - 100 });
  const checkouts = new Map<string, { directory: string; bytes: string }>();
  for (const name of ['generated', 'edited', 'formatted', 'mode', 'unpublished', 'human-input', 'missing-transcript', 'binary']) {
    const directory = join(source, '.claude/worktrees', `neo-${name}`);
    git(source, 'worktree', 'add', '-q', '--detach', directory, 'HEAD');
    if (name === 'unpublished') git(directory, 'commit', '--allow-empty', '-qm', 'Unpublished work');
    const overlay = { ...baseline, env: {
      HYPERNEO_WORKTREES: join(data, 'worktrees'),
      HYPERNEO_BUILDS: join(data, 'work/builds', workerWorkKey(directory)),
    }, ...(name === 'edited' && { permissions: { allow: ['Write'] } }) };
    const bytes = JSON.stringify(overlay, null, name === 'formatted' ? 2 : undefined);
    writeFileSync(join(directory, settings), bytes);
    chmodSync(join(directory, settings), name === 'mode' ? 0o644 : 0o600);
    if (name === 'binary') writeFileSync(join(directory, 'build.bin'), Buffer.from([0, 1, 255]));
    checkouts.set(name, { directory, bytes });

    const cliSessionId = crypto.randomUUID();
    const ref = { adapter: 'claude-desktop', id: `local_${cliSessionId}` } as const;
    writeFileSync(join(scope, `${ref.id}.json`), JSON.stringify({ sessionId: ref.id, cliSessionId,
      title: name, cwd: directory, originCwd: source, lastActivityAt: finishedAt, isArchived: true }));
    if (name !== 'missing-transcript') {
      const transcript = claudeTranscriptPath(join(home, '.claude/projects'), { cliSessionId, cwd: directory })!;
      mkdirSync(dirname(transcript), { recursive: true });
      writeFileSync(transcript, JSON.stringify({ type: 'user', uuid: crypto.randomUUID(), sessionId: cliSessionId,
        cwd: directory, timestamp: new Date(finishedAt + (name === 'human-input' ? 1 : -1)).toISOString(),
        message: { role: 'user', content: 'Synthetic input' } }) + '\n');
    }
    const todo = todos.addTodo(name, matter.id, { title: name, doneWhen: 'Delivered', instruction: null,
      named: null, check: null }, finishedAt - 100);
    bindings.create(todo.id, { verb: 'start', adapter: ref.adapter });
    bindings.recordRef(todo.id, ref);
    todos.updateTodo(todo, { state: 'done', finishedAt }, finishedAt);
    await app.db.gateway.call(workStartedSessionWrites, 'recordStarted', ref, directory, {
      startedBy: 'proof', machine: hostname(), folder: directory, checkout: directory, harness: ref.adapter, todoId: todo.id,
    });
    await app.db.gateway.call(workStartedSessionWrites, 'recordArchived', ref, 'proof');
  }

  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'rpc.ts'), 'work.cleanup.sweep'], {
    env: { ...process.env, VERIFY_PORT: String(app.server.port) }, stdout: 'pipe', stderr: 'inherit',
  });
  const [output, status] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  assert.equal(status, 0, output);
  const { reply } = JSON.parse(output);
  const removed = reply.removed.map(({ directory }: { directory: string }) => directory);
  const kept = Object.values(reply.kept).flat();
  console.log(JSON.stringify({ removed: removed.length, kept: kept.length, reply }));
  assert.deepEqual(removed, [checkouts.get('generated')!.directory]);
  for (const [name, reason] of [
    ['human-input', 'The session has human input since the todo finished.'],
    ['missing-transcript', 'The session transcript could not be checked since the todo finished.'],
    ['unpublished', 'The worktree has unpushed commits or cannot be verified; kept.'],
    ['binary', 'worker_folder_dirty: 1 file left: build.bin'],
  ]) assert(reply.kept[reason]?.includes(checkouts.get(name)!.directory), name);
  assert.equal(existsSync(checkouts.get('generated')!.directory), false);
  assert.equal(git(source, 'show', `origin/dev:${settings}`), committed);
  for (const [name, { directory, bytes }] of checkouts) {
    if (name === 'generated') continue;
    assert(kept.includes(directory), name);
    assert.equal(readFileSync(join(directory, settings), 'utf8'), bytes, name);
  }
  assert.deepEqual(readFileSync(join(checkouts.get('binary')!.directory, 'build.bin')), Buffer.from([0, 1, 255]));
} finally {
  await app.cleanup();
}
