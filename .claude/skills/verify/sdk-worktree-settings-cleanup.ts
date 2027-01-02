import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { archiveSession, getSessionInfo } from '../../../packages/daemon/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { readClaudeCodeFolders } from '../../../packages/daemon/src/lib/drivers/claude-code-adapter.ts';
import { claudeTranscriptPath } from '../../../packages/daemon/src/lib/drivers/claude-desktop-adapter.ts';
import { createdCheckoutIdentity } from '../../../packages/daemon/src/lib/drivers/work-placement.ts';
import { lookupWorktreeBaseDir } from '../../../packages/daemon/src/lib/worktree-path-utils.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { workStartedSessionWrites } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';

const run = process.argv.at(-1)!;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
const source = join(run, 'source');
const origin = join(run, 'origin.git');
const projects = join(run, 'home/.claude/projects');
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env,
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  } }).trim();
mkdirSync(source);
git(run, 'init', '-q', '--bare', '-b', 'dev', origin);
git(source, 'init', '-q', '-b', 'dev');
writeFileSync(join(source, 'README.md'), 'published\n');
git(source, 'add', '--', 'README.md');
git(source, 'commit', '-qm', 'Publish the fixture');
git(source, 'remote', 'add', 'origin', origin);
git(source, 'push', '-q', 'origin', 'dev');
writeFileSync(join(run, 'bin/claude'), "#!/bin/sh\necho '[]'\n", { mode: 0o700 });

const app = await createDaemonApp({ config: { ...getConfig({ host: '127.0.0.1', port: 0,
  dbPath: join(run, 'data/daemon.db'), workspaceRoot: source }), disableGoalProcessing: true }, verbose: false });
const rpc = async (method: string, input: object) => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'rpc.ts'), method, JSON.stringify(input)], {
    env: { ...process.env, VERIFY_PORT: String(app.server.port) }, stdout: 'pipe', stderr: 'inherit',
  });
  const [output, status] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  assert.equal(status, 0, output);
  return JSON.parse(output).reply;
};
const cases = ['archive', 'untracked', 'ignored', 'custom', 'whitespace', 'tracked', 'dirty', 'unpushed',
  'open', 'in-use', 'human-input', 'unknown-identity'] as const;
const root = await lookupWorktreeBaseDir(source);
let held: Awaited<ReturnType<typeof open>> | undefined;
let removedOnArchive = false;
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const raw = app.db.getDatabase();
  const todos = new NeoAskTodoRepository(raw);
  const bindings = new NeoTodoSessionRepository(raw);
  const at = Date.now();
  const now = new Date(at).toISOString();
  const matter = todos.openMatter({ id: 'settings-cleanup', sessionId: 'proof', projectId: null,
    sourcePlan: null, originMessageId: null, title: 'Settings cleanup', request: 'Release workers', createdAt: at });
  for (const name of cases) {
    const directory = join(root, name);
    git(source, 'worktree', 'add', '-q', '--detach', directory, 'HEAD');
    const settings = join(directory, '.claude/settings.local.json');
    mkdirSync(dirname(settings));
    writeFileSync(settings, name === 'custom' ? '{"permissions":{}}' : name === 'whitespace' ? '{}\n' : '{}');
    if (name === 'ignored') {
      writeFileSync(join(directory, '.gitignore'), '/.claude/settings.local.json\n');
      git(directory, 'add', '--', '.gitignore');
      git(directory, 'commit', '-qm', 'Ignore worker settings');
      git(directory, 'push', '-q', 'origin', 'HEAD:refs/heads/ignore-settings');
    }
    if (name === 'tracked') {
      git(directory, 'add', '--', '.claude/settings.local.json');
      git(directory, 'commit', '-qm', 'Publish tracked settings');
      git(directory, 'push', '-q', 'origin', 'HEAD:refs/heads/track-settings');
    }
    if (name === 'unpushed') git(directory, 'commit', '--allow-empty', '-qm', 'Unpublished commit');
    if (name === 'dirty') writeFileSync(join(directory, 'README.md'), 'uncommitted\n');
    if (name === 'in-use') held = await open(settings);
    const nativeIds = name === 'untracked' ? [crypto.randomUUID(), crypto.randomUUID()] : [];
    for (const id of nativeIds) {
      const path = claudeTranscriptPath(projects, { cliSessionId: id, cwd: directory })!;
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ type: 'user', uuid: crypto.randomUUID(), sessionId: id,
        cwd: directory, timestamp: now, message: { role: 'user', content: 'Synthetic worker task' } }) + '\n');
      await archiveSession(id, { dir: directory });
      assert.equal((await getSessionInfo(id, { dir: directory }))?.archived, true);
    }
    if (nativeIds.length) {
      const scanned = (await readClaudeCodeFolders(projects, new Map())).map(({ sessionId }) => sessionId);
      assert(nativeIds.every((id) => scanned.includes(id)));
    }
    const identity = await createdCheckoutIdentity(directory, true);
    assert(identity, name);
    const ref = { adapter: 'hyperneo', id: crypto.randomUUID() } as const;
    const archived = name !== 'archive';
    await app.db.createSession({
      id: ref.id, title: name, workspacePath: directory, status: archived ? 'archived' : 'active', sdkSessionId: nativeIds[0],
      ...(archived ? { archivedAt: now } : {}), createdAt: now, lastActiveAt: now,
      worktree: { worktreePath: directory, mainRepoPath: source, branch: 'detached', isWorktree: true },
      config: { model: 'claude-sonnet-4-5-20250929', maxTokens: 8192, temperature: 1 },
      metadata: {
        pastSdkSessionIds: nativeIds.slice(1), ...(archived ? { workerResourcesReleasedAt: now } : {}),
        ...(name === 'unknown-identity' ? {} : { workerCheckoutIdentity: identity }),
        messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0,
      },
    });
    if (name === 'human-input') {
      raw.prepare(`INSERT INTO sdk_messages (id, session_id, message_type, sdk_message, timestamp, input_kind)
        VALUES (?, ?, 'user', '{}', ?, 'human')`).run(crypto.randomUUID(), ref.id, now);
    }
    if (name === 'open') {
      raw.prepare(`INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata)
        VALUES (?,?,'general',?,?,?,'active','{}','{}')`).run(crypto.randomUUID(), 'Open checkout', directory, now, now);
    }
    const todo = todos.addTodo(name, matter.id, { title: name, doneWhen: 'Delivered',
      instruction: null, named: null, check: null }, at);
    bindings.create(todo.id, { verb: 'start', adapter: 'hyperneo' });
    bindings.recordRef(todo.id, ref);
    todos.updateTodo(todo, { state: 'done', finishedAt: at + 1 }, at + 1);
    await app.db.gateway.call(workStartedSessionWrites, 'recordStarted', ref, directory, {
      startedBy: 'proof', machine: hostname(), folder: directory, checkout: directory, harness: 'hyperneo', todoId: todo.id,
    });
    if (archived) {
      await app.db.gateway.call(workStartedSessionWrites, 'recordArchived', ref, 'proof');
      if (['untracked', 'custom', 'dirty', 'unpushed', 'open', 'human-input'].includes(name))
        raw.prepare('INSERT INTO work_cleanup_gone (key, gone_at) VALUES (?, ?)').run(`keep:${directory}`, at);
    } else {
      const result = await rpc('neo.session.archive', { ref });
      console.log(JSON.stringify({ initialArchive: result, checkoutExists: existsSync(directory) }));
      assert.equal(app.db.getSession(ref.id)?.status, 'archived');
      removedOnArchive = result.ok && result.value.worktree?.removed === true && !existsSync(directory);
    }
  }
  const reply = await rpc('work.cleanup.sweep', {});
  const removed = reply.removed.map(({ directory }: { directory: string }) => directory).sort();
  const kept = Object.values(reply.kept).flat();
  console.log(JSON.stringify({ removed: removed.length, kept: kept.length, archivedSdkTranscripts: 2, reply }));
  assert(removedOnArchive, 'Initial archive must remove the checkout');
  assert(reply.kept['The archived session has human input; kept.']?.includes(join(root, 'human-input')));
  assert(reply.kept['The worktree has tracked Claude settings; kept.']?.includes(join(root, 'tracked')));
  assert.deepEqual(removed, ['ignored', 'untracked'].map((name) => join(root, name)));
  for (const name of cases) {
    if (name === 'archive') continue;
    const directory = join(root, name);
    assert.equal(existsSync(directory), !removed.includes(directory), name);
    if (!removed.includes(directory)) assert(kept.includes(directory), name);
  }
} finally {
  await held?.close();
  await app.cleanup();
}
