process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as asyncFs from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { hostname } from 'node:os';
import { spyOn } from 'bun:test';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { WORKTREE_MARKED } from '../../../packages/daemon/src/lib/drivers/work-placement.ts';
import { workerRoot } from '../../../packages/daemon/src/lib/data-dir.ts';
import { requestWorkCleanupSweep } from '../../../packages/daemon/src/lib/work-cleanup/disk-guard.ts';
import { prepareWorkerOutputs, receipt as outputReceipt } from '../../../packages/daemon/src/lib/work-cleanup/output-ownership.ts';
import { todoEvidenceFile, workerWorkKey, workerWorkLocations } from '../../../packages/daemon/src/lib/work-locations.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { recordWorkerStarted } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
process.env.HYPERNEO_TEST_OWN_PROCESSES = '1';
process.env.PATH = [join(run, 'bin'), dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
mkdirSync(join(run, 'evidence'), { recursive: true });
const source = join(run, 'source');
mkdirSync(source);
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
git(source, 'init', '-q', '-b', 'dev');
const imported = spawnSync('git', ['fast-import', '--quiet'], { cwd: source, encoding: 'utf8',
  input: 'commit refs/heads/dev\ncommitter Proof <proof@example.com> 1700000000 +0000\ndata 7\nfixture\n\ndone\n' });
assert.equal(imported.status, 0, imported.stderr);
git(run, 'clone', '-q', '--bare', source, join(run, 'origin.git'));
git(source, 'remote', 'add', 'origin', join(run, 'origin.git'));
git(source, 'fetch', '-q', 'origin');
const app = await createDaemonApp({ config: { ...getConfig({ host: '127.0.0.1', port: 0,
  dbPath: join(run, 'data/daemon.db'), workspaceRoot: join(run, 'home') }), disableGoalProcessing: true }, verbose: false });
const evidence: Record<string, unknown> = {};
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const raw = app.db.getDatabase();
  const root = `neo:${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  raw.prepare('INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(root, 'Synthetic Neo', 'general', join(run, 'home'), now, now, 'active', '{}', '{}');
  new NeoRepository(raw).reserveBinding({ sessionId: root, kind: 'neo', projectId: null });
  const trees: Record<string, string> = {};
  const late = new Map<string, string>();
  let todoWorker = '';
  let humanWorker = '';
  for (const key of ['clean', 'unsaved', 'marked-a', 'marked-b', 'late-a', 'late-b', 'live', 'todo', 'human']) {
    const id = crypto.randomUUID();
    const tree = await app.sessionManager.getWorktreeManager().createWorktree({ sessionId: id, repoPath: source });
    assert.ok(tree);
    trees[key] = tree.worktreePath;
    if (key.startsWith('late-')) {
      late.set(tree.worktreePath, id);
      writeFileSync(join(tree.worktreePath, 'pending.txt'), 'unsaved');
    }
    await app.db.createSession({ id, title: `Sweep ${key}`, workspacePath: tree.worktreePath, worktree: tree,
      createdAt: now, lastActiveAt: now, status: key === 'clean' || key === 'unsaved' || key.startsWith('marked-') || late.has(tree.worktreePath) ? 'archived' : 'active',
      config: { model: 'claude-sonnet-4-5-20250929', maxTokens: 8192, temperature: 1 },
      metadata: { ...(key === 'marked-a' || late.has(tree.worktreePath) ? { worktreeCleanup: {
        directory: tree.worktreePath, reason: key === 'marked-a' ? WORKTREE_MARKED : 'busy', removed: false,
      } } : {}), messageCount: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: 0, toolCallCount: 0 } });
    if (key !== 'clean' && key !== 'live') recordWorkerStarted(raw, { adapter: 'hyperneo', id });
    if (key === 'todo') todoWorker = id;
    if (key === 'human') humanWorker = id;
  }
  const todos = new NeoAskTodoRepository(raw);
  const ask = todos.openMatter({ id: 'sweep-ask', sessionId: root, projectId: null, originMessageId: null,
    title: 'Sweep proof', request: 'Retain active work', createdAt: Date.now() });
  const prior = todos.addTodo('prior-release', ask.id, { title: 'Prior release', doneWhen: 'Done', instruction: null, named: null, check: null }, Date.now());
  todos.updateTodo(prior, { state: 'done', finishedAt: Date.now() }, Date.now());
  new NeoTodoSessionRepository(raw).recordReleased(prior.id, {
    ok: true, value: { worktree: { directory: trees['marked-b'], reason: WORKTREE_MARKED, removed: false } },
  });
  const todo = todos.addTodo('sweep-todo', ask.id, { title: 'Finished worker', doneWhen: 'Done', instruction: null, named: null, check: null }, Date.now());
  new NeoTodoSessionRepository(raw).create(todo.id, { verb: 'start', adapter: 'hyperneo' });
  raw.prepare('UPDATE neo_todo_sessions SET ref = ? WHERE todo_id = ?').run(JSON.stringify({ adapter: 'hyperneo', id: todoWorker }), todo.id);
  todos.updateTodo(todo, { state: 'done', finishedAt: Date.now() }, Date.now());
  await prepareWorkerOutputs(trees.todo);
  recordWorkerStarted(raw, { adapter: 'hyperneo', id: todoWorker }, {
    startedBy: 'fixture', machine: hostname(), folder: trees.todo, harness: 'hyperneo',
  });
  const archiveOutput = workerWorkLocations(trees.todo).builds;
  const archiveFile = join(archiveOutput, 'compiled.o');
  writeFileSync(archiveFile, 'compiled');
  const archiveReceipt = outputReceipt(archiveOutput);
  const savedReceipt = readFileSync(archiveReceipt, 'utf8');
  const humanSessions = new NeoTodoSessionRepository(raw);
  const protectedTodo = todos.addTodo('sweep-human-todo', ask.id, { title: 'Finished worker with human input', doneWhen: 'Done', instruction: null, named: null, check: null }, Date.now());
  humanSessions.create(protectedTodo.id, { verb: 'start', adapter: 'hyperneo' });
  humanSessions.recordRef(protectedTodo.id, { adapter: 'hyperneo', id: humanWorker });
  const finishedAt = Date.now() - 1_000;
  todos.updateTodo(protectedTodo, { state: 'done', finishedAt }, finishedAt);
  assert(await app.db.saveSDKMessage(humanWorker, {
    uuid: crypto.randomUUID(), type: 'user', inputKind: 'human', parent_tool_use_id: null,
    message: { role: 'user', content: 'Synthetic human follow-up after finish' },
  } as SDKMessage));
  humanSessions.recordReleased(protectedTodo.id, { kept: 'human_input' });
  const retainedEvidence = [
    join(run, 'data/work/evidence', workerWorkKey(trees.todo), 'result.md'), todoEvidenceFile(todo.id),
  ];
  for (const file of retainedEvidence) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'Retained completion evidence');
  }
  writeFileSync(join(trees.unsaved, 'draft.txt'), 'keep this draft');
  const unknown = join(workerRoot(), 'worktrees/orphan');
  const humanCodex = join(run, 'home/.codex/worktrees/human/source');
  const humanClaude = join(source, '.claude/worktrees/human');
  const oldRoots = ['worktrees/orphan', 'projects/old/worktrees/stale', 'claude-worktrees/stale', 'work/builds/hn-stale', 'work/scratch/hn-stale']
    .map((path) => join(run, 'data', path));
  for (const path of [unknown, humanCodex, humanClaude, ...oldRoots]) {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'keep.txt'), 'human or unknown');
  }
  const broken = join(workerRoot(), 'projects/broken/worktrees');
  mkdirSync(dirname(broken), { recursive: true });
  writeFileSync(broken, 'not a directory');
  const rpc = (name = 'work.cleanup.sweep') => new Promise<unknown>((resolveReply, reject) => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, 'rpc.ts'), name, '{}'], {
      env: { ...process.env, VERIFY_PORT: String(app.server.port) }, stdout: 'pipe', stderr: 'inherit',
    });
    void Promise.all([new Response(child.stdout).text(), child.exited]).then(([text, code]) => {
      if (code !== 0) reject(new Error(`RPC exit ${code}: ${text}`));
      else resolveReply(JSON.parse(text));
    }, reject);
  });
  const operation = app.sessionManager.getOperationRegistry().get('work.cleanup.sweep');
  assert(operation);
  evidence.refused = await operation.execute({}, { source: 'rpc' });
  assert.deepEqual(evidence.refused, { accepted: false, reason: 'human_or_neo_only' });
  assert(existsSync(trees.todo), 'an unauthorized caller cannot release the worktree');
  type Receipt = { reply: { removed: { directory: string; reason: string }[]; kept: Record<string, string[]>; outputs: Record<string, { directory: string; files: number; bytes: number }[]> } };
  const gateway = app.db.gateway;
  const originalCall = gateway.call.bind(gateway);
  const originalOpen = asyncFs.open;
  const originalUnlink = asyncFs.unlink;
  const reads = { folders: 0, reused: 0, shared: 0, reasonReads: 0 };
  let lateTree = '';
  let retryFailed = false;
  gateway.call = async (...args) => {
    const [op, method, ...params] = args;
    if (op.name === 'work.cleanup.reads') {
      if (!op.background?.({ method, args: params })) reads.shared++;
      if (method === 'protection' && !params[3]) {
        if (!lateTree) {
          lateTree = [...late.keys()].find((path) => path !== params[0])!;
          const kept = await app.sessionManager.cleanupArchivedWorktree(late.get(lateTree)!);
          assert.match(kept?.reason ?? '', /uncommitted changes/);
          fs.unlinkSync(join(lateTree, 'pending.txt'));
        }
        reads.folders++;
        if (params[4]) reads.reused++;
      }
      if (method === 'markedDirectories') reads.reasonReads++;
    }
    return originalCall(...args);
  };
  const unlinkSpy = spyOn(asyncFs, 'unlink').mockImplementation(async (path) => {
    await originalUnlink(path);
    if (path === archiveReceipt && !existsSync(archiveFile)) writeFileSync(archiveReceipt, savedReceipt);
  });
  const readSpy = spyOn(asyncFs, 'open').mockImplementation(async (...args) => {
    if (args[0] === archiveReceipt && !existsSync(archiveFile)) {
      retryFailed = true;
      throw Object.assign(new Error('synthetic read error'), { code: 'EACCES' });
    }
    return originalOpen(...args);
  });
  let first: Receipt;
  try {
    first = await slowSweep('folderInUse', trees.unsaved);
  } finally {
    gateway.call = originalCall;
    readSpy.mockRestore();
    unlinkSpy.mockRestore();
  }
  evidence.first = first;
  evidence.reads = reads;
  console.log(JSON.stringify(reads));
  assert(lateTree && !existsSync(join(lateTree, 'pending.txt')));
  for (const tree of [trees['marked-a'], trees['marked-b'], lateTree]) {
    assert(first.reply.kept[WORKTREE_MARKED]?.includes(tree), JSON.stringify(first.reply.kept));
    assert(existsSync(tree));
  }
  assert(reads.folders >= 2);
  assert.equal(reads.shared, 0);
  assert.equal(reads.reused, reads.folders);
  assert.equal(reads.reasonReads, 1);
  assert(retryFailed, 'a redundant receipt check failed after the root was removed');
  assert.equal(existsSync(archiveFile), false, 'archive removes the finished output');
  assert.deepEqual(first.reply.outputs.removed?.find(({ directory }) => directory === archiveOutput), {
    directory: archiveOutput, files: 1, bytes: 8,
  });
  assert.deepEqual(first.reply.removed, []);
  assert(Object.values(first.reply.kept).some((kept) => kept.includes(trees.todo)));
  assert(first.reply.kept.error.includes(broken), 'listing failure is retained without aborting the sweep');
  assert.equal(existsSync(trees.clean), true, JSON.stringify(evidence.first));
  assert(first.reply.kept.not_started_by_us.includes(trees.clean));
  assert.equal(existsSync(trees.todo), true, JSON.stringify(evidence.first));
  assert(raw.prepare('SELECT released_at FROM work_started_sessions WHERE id = ?').get(todoWorker));
  assert.equal(app.db.getSession(todoWorker)?.status, 'archived');
  evidence.finishedWorkerStatus = app.db.getSession(todoWorker)?.status;
  evidence.humanWorkerStatus = app.db.getSession(humanWorker)?.status;
  assert.equal(evidence.humanWorkerStatus, 'active', 'cleanup must keep the worker with newer human input');
  assert(existsSync(trees.human));

  for (const path of [trees.unsaved, trees.live, unknown, humanCodex, humanClaude, ...oldRoots]) assert(existsSync(path), path);
  const receipt = JSON.stringify(evidence.first);
  assert(Object.entries(first.reply.kept).some(([reason, kept]) => reason.includes('changes') && kept.includes(trees.unsaved)), receipt);
  assert(receipt.includes('unknown'));
  assert(!receipt.includes(humanCodex));
  assert(!receipt.includes(humanClaude));
  for (const path of oldRoots) assert(!receipt.includes(path), `old data-root folder ${path} is outside the sweep`);
  let attempts = 0;
  gateway.call = async (...args) => {
    if (args[1] === 'markedDirectories' && ++attempts === 1)
      throw new Error('synthetic background read failure');
    return originalCall(...args);
  };
  try {
    evidence.second = await rpc();
  } finally {
    gateway.call = originalCall;
  }
  const recovered = (evidence.second as Receipt).reply.kept[WORKTREE_MARKED] ?? [];
  evidence.recovery = { attempts, marked: recovered.length };
  console.log(JSON.stringify(evidence.recovery));
  assert.equal(attempts, 2);
  assert(recovered.length >= 2);
  for (const tree of [trees['marked-a'], trees['marked-b'], lateTree]) assert(existsSync(tree));
  assert.equal(existsSync(trees.clean), true);
  assert((evidence.second as typeof first).reply.kept.not_started_by_us.includes(trees.clean));
  const cleanupNotes = raw.prepare("SELECT payload FROM job_queue WHERE queue = 'neo_notes' AND instr(payload, 'Work cleanup:') > 0");
  const manualNotes = cleanupNotes.all().length;
  assert.equal(manualNotes, 2, 'manual sweeps queue a cleanup digest');
  raw.prepare("UPDATE job_queue SET run_at = ? WHERE status = 'pending'").run(Date.now() + 2 * 86400000);
  const job = app.jobQueue.enqueue({ queue: 'work.cleanup.sweep', payload: {}, runAt: Date.now() });
  await app.jobProcessor.tick();
  await app.jobProcessor.stop();
  const scheduledJob = app.jobQueue.getJob(job.id);
  evidence.scheduledJob = scheduledJob;
  assert(scheduledJob?.status === 'completed');
  const saved = JSON.parse(raw.prepare('SELECT result FROM job_queue WHERE id = ?').get(job.id).result);
  assert(saved.kept.not_started_by_us.includes(trees.clean));
  assert(saved.kept.error.includes(broken));
  for (const path of [humanClaude, humanCodex]) {
    assert(saved.kept.shared_without_worker.includes(workerWorkKey(path)));
    assert(!JSON.stringify(saved).includes(path));
  }
  evidence.skipped = saved.kept.shared_without_worker;
  evidence.humanWorkerAfterHourlySweep = app.db.getSession(humanWorker)?.status;
  assert.equal(evidence.humanWorkerAfterHourlySweep, 'active');
  const { startedAt, completedAt } = scheduledJob;
  assert(startedAt !== null && completedAt !== null);
  const next = app.jobQueue.listJobs({ queue: 'work.cleanup.sweep', status: 'pending' });
  assert.equal(next.length, 1);
  const nextRunAt = next[0].runAt;
  const hourMs = 60 * 60 * 1000;
  evidence.nextRun = { runAt: nextRunAt, delayFromCompletionMs: nextRunAt - completedAt, pendingCount: next.length };
  assert(nextRunAt >= startedAt + hourMs && nextRunAt <= completedAt + hourMs,
    `expected one-hour reschedule, got ${nextRunAt - completedAt} ms after the sweep`);
  const scheduledNotes = cleanupNotes.all().length - manualNotes;
  evidence.digests = { manual: manualNotes, scheduled: scheduledNotes };
  assert.equal(scheduledNotes, 0, 'a scheduled sweep with no removals queues no cleanup digest');
  const diskJob = await requestWorkCleanupSweep(app.jobQueue);
  assert(diskJob);
  await app.jobProcessor.tick();
  await app.jobProcessor.stop();
  assert.equal(app.jobQueue.getJob(diskJob.id)?.status, 'completed');
  const diskNotes = cleanupNotes.all().length - manualNotes;
  evidence.digests = { manual: manualNotes, scheduled: scheduledNotes, disk: diskNotes };
  assert.equal(diskNotes, 1, 'a low-disk sweep queues a cleanup digest');
  assert.deepEqual(app.jobQueue.listJobs({ queue: 'work.cleanup.sweep', status: 'pending' }).map(({ id }) => id), [next[0].id]);
  for (const file of retainedEvidence) assert.equal(readFileSync(file, 'utf8'), 'Retained completion evidence');
  for (const path of oldRoots) assert.equal(readFileSync(join(path, 'keep.txt'), 'utf8'), 'human or unknown');
  evidence.oldRootsUntouched = oldRoots;
  evidence.retainedEvidence = retainedEvidence;
  evidence.mailbox = raw.prepare("SELECT payload FROM job_queue WHERE queue = 'neo_notes'").all();
  assert(JSON.stringify(evidence.mailbox).includes('Work cleanup:'), 'cleanup reaches the attention digest');
  evidence.retained = [trees.clean, trees.unsaved, trees.live, unknown, humanCodex, humanClaude].length;
  console.log('PASS: the sweep archived a finished worker and retained all legacy checkouts and left the old data-root folders alone. The scheduled job completed with one run queued an hour later.');

  const nested = join(trees.clean, 'nested');
  const alias = join(run, 'live-workspace');
  mkdirSync(nested);
  fs.symlinkSync(nested, alias, 'dir');
  raw.prepare(`INSERT INTO sessions (id,title,workspace_path,created_at,last_active_at,status,config,metadata)
    VALUES ('resident','Live workspace',?,'now','now','active','{}','{}')`).run(alias);

  const sweep = await slowSweep('slowRealpath', alias);
  assert(sweep.reply.kept.live.includes(trees.clean), 'the symlinked live workspace protects its checkout');
  assert.equal(existsSync(nested), true);
  assert.equal(readFileSync(join(trees.unsaved, 'draft.txt'), 'utf8'), 'keep this draft');

  async function slowSweep(target: string, candidate: string) {
    const delayMs = target === 'folderInUse' ? 1_200 : 1_350;
    const lookup = Promise.withResolvers<void>();
    let delayedLookups = 0;
    let lookupPending = false;
    const hold = (path: unknown) => {
      if (delayedLookups > 0) return false;
      if (path !== candidate || (target === 'folderInUse' && !new Error().stack?.includes(target))) return false;
      delayedLookups++;
      lookupPending = true;
      lookup.resolve();
      return true;
    };
    const syncRealpath = fs.realpathSync;
    const lookupMethod = target === 'slowRealpath' && process.platform === 'darwin' ? 'readlink' : 'realpath';
    const asyncRealpath = asyncFs[lookupMethod];
    const syncSpy = spyOn(fs, 'realpathSync').mockImplementation((path, options) => {
      if (hold(path)) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
        lookupPending = false;
      }
      return syncRealpath(path, options);
    });
    const asyncSpy = spyOn(asyncFs, lookupMethod).mockImplementation(async (path, options) => {
      if (hold(path)) {
        await new Promise((done) => setTimeout(done, delayMs));
        lookupPending = false;
      }
      return asyncRealpath(path, options);
    });
    let lastTick = performance.now();
    let longestBlock = 0;
    let blocksOverOneSecond = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      const lag = now - lastTick - 10;
      lastTick = now;
      longestBlock = Math.max(longestBlock, lag);
      if (lag >= 1_000) blocksOverOneSecond++;
    }, 10);
    try {
      const sweeping = (rpc() as Promise<Receipt>).finally(() => lookup.resolve());
      const checkingHealth = lookup.promise.then(async () => {
        const reply = await rpc('rpc:system.health') as { reply: { status: string } };
        assert.equal(reply.reply.status, 'ok');
        return lookupPending;
      });
      const [sweep, healthDuringLookup] = await Promise.all([
        sweeping,
        checkingHealth,
      ]);
      const result = { delayedLookups, blocksOverOneSecond, longestBlockMs: Math.round(longestBlock), healthDuringLookup };
      evidence[target] = result;
      console.log(JSON.stringify({ target, ...result }));
      assert.equal(delayedLookups, 1);
      assert.equal(blocksOverOneSecond, 0);
      assert.equal(healthDuringLookup, true, 'health must reply before the slow lookup returns');
      return sweep;
    } finally {
      clearInterval(timer);
      asyncSpy.mockRestore();
      syncSpy.mockRestore();
    }
  }
} finally {
  await app.cleanup();
  writeFileSync(join(run, 'evidence/work-cleanup-sweep.json'), JSON.stringify(evidence, null, 2));
}
