import { reuseIdleWorker, type WorkVerbDeps } from '../../../packages/daemon/src/lib/drivers/work-operations.ts';
import { retargetWorkDeliveryInput } from '../../../packages/daemon/src/storage/repositories/work-turn-todo-worker.ts';
import { invokeOperation } from '../../../packages/daemon/src/lib/operations/invoke.ts';
import { releaseNeoTodoWorkers } from '../../../packages/daemon/src/lib/neo/todo-release.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { folderInUse } from '../../../packages/daemon/src/lib/drivers/work-placement.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import {
  recordWorkArchived,
  recordWorkerStarted,
} from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'));
const source = join(run, 'source');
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

const codexHome = join(run, 'home/.codex');
const codexCheckout = join(codexHome, 'worktrees', 'replacement', 'source');
const codexRef = { adapter: 'codex-desktop', id: crypto.randomUUID() };
mkdirSync(join(codexHome, 'worktrees'), { recursive: true });
git(source, 'worktree', 'add', '-q', '--detach', codexCheckout, 'HEAD');
const rollout = join(run, 'replacement.jsonl');
writeFileSync(rollout, '');
const native = new Database(join(codexHome, 'state_5.sqlite'));
try {
  native.exec(`CREATE TABLE projects (id TEXT, name TEXT, updated_at_ms INTEGER);
    CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT);
    CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT, first_user_message TEXT,
      cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT)`);
  native.prepare("INSERT INTO threads VALUES (?, 'Replacement', '', '', ?, 'vscode', 1, ?, ?)")
    .run(codexRef.id, codexCheckout, Date.now(), rollout);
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
type Digest = { removed: { directory: string }[]; kept: Record<string, string[]> };
const evidence: Record<string, unknown> = {};
try {
  await app.spaceRuntimeService.ready();
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const raw = app.db.getDatabase();
  const neo = `neo:${crypto.randomUUID()}`;
  const now = Date.now();
  const iso = new Date(now).toISOString();
  raw.prepare(`INSERT INTO sessions (id,title,type,workspace_path,created_at,last_active_at,status,config,metadata)
    VALUES (?, 'Synthetic Neo', 'general', ?, ?, ?, 'active', '{}', '{}')`).run(
    neo, join(run, 'home'), iso, iso
  );
  new NeoRepository(raw).reserveBinding({ sessionId: neo, kind: 'neo', projectId: null });
  const todos = new NeoAskTodoRepository(raw);
  const sessions = new NeoTodoSessionRepository(raw);
  const matter = todos.openMatter({
    id: 'cleanup-proof', sessionId: neo, projectId: null, originMessageId: null,
    title: 'Cleanup proof', request: 'Archive moved workers', createdAt: now,
  });
  const add = (id: string) => todos.addTodo(id, matter.id, {
    title: id, doneWhen: 'Ready', instruction: null, named: null, check: null,
  }, now);
  const moved = add('superseded');
  const worker = async (title: string) => ({
    adapter: 'hyperneo', id: await app.sessionManager.createSession({
      title, workspacePath: source, worktreeMode: 'worktree', exclusiveWorkspace: true,
    }),
  });
  const old = await worker('old');
  const current = await worker('current');
  sessions.create(moved.id, { verb: 'start', adapter: 'hyperneo' });
  for (const ref of [old, current]) {
    recordWorkerStarted(raw, ref, {
      startedBy: neo, todoId: moved.id, machine: hostname(), folder: source,
      checkout: app.db.getSession(ref.id)!.worktree!.worktreePath, harness: ref.adapter, role: 'do',
    });
    sessions.recordRef(moved.id, ref, Date.now());
    raw.prepare("INSERT OR REPLACE INTO work_sessions (adapter,id,name,status,updated_at) VALUES (?, ?, ?, 'done', ?)").run(ref.adapter, ref.id, ref.id, Date.now());
  }
  todos.updateTodo(moved, { state: 'blocked', startedAt: now }, Date.now());
  const candidate = sessions.finishedWorkers(0).find(row => row.ref.id === old.id);
  assert(candidate?.supersededStart);
  const delivery = await sessions.inputs.accept(moved.id, neo, { verb: 'send', ref: old }, 'Pending', Date.now());
  assert(!sessions.finishedWorkers(0).some(row => row.ref.id === old.id));
  await sessions.inputs.recordOutcome(delivery, { failure: 'not sent' }, Date.now());
  sessions.recordRef(moved.id, old, Date.now());
  assert.equal(sessions.fenceWorkerRelease(old, Date.now(), 'superseded worker', candidate.supersededStart), 'live');
  sessions.recordRef(moved.id, current, Date.now());
  const registry = app.sessionManager.getOperationRegistry();
  await releaseNeoTodoWorkers(sessions, (actor, name, input) => invokeOperation(registry, name, input, actor),
    (message, error) => { throw new Error(message, { cause: error }); });
  evidence.old = app.db.getSession(old.id)?.status;
  evidence.current = app.db.getSession(current.id)?.status;
  assert.equal(evidence.current, 'active');
  const starting = add('preparing');
  sessions.create(starting.id, { verb: 'start', adapter: 'codex-desktop' });
  todos.updateTodo(starting, { state: 'doing', startedAt: now }, now);
  const codexTodo = todos.addTodo('desktop-receipt-mismatch', matter.id, {
    title: 'Moved to Codex', doneWhen: 'Done', instruction: null, named: null, check: null,
  }, now);
  sessions.create(codexTodo.id, { verb: 'start', adapter: 'hyperneo' });
  sessions.recordRef(codexTodo.id, { adapter: 'hyperneo', id: crypto.randomUUID() });
  sessions.recordReleased(codexTodo.id, {
    ok: true, value: { archived: true, worktree: { removed: true, directory: join(run, 'previous-checkout') } },
  });
  sessions.recordRef(codexTodo.id, codexRef);
  recordWorkerStarted(raw, codexRef, {
    startedBy: neo, todoId: codexTodo.id, machine: hostname(), folder: source,
    checkout: codexCheckout, harness: codexRef.adapter,
  });
  todos.updateTodo(codexTodo, { state: 'done', finishedAt: now }, now);
  const paths = new Map([['desktop-receipt-mismatch', codexCheckout]]);
  for (const label of ['clean', 'legacy', 'archived-record', 'dirty', 'occupied', 'receipt-mismatch']) {
    const exclusive = ['clean', 'dirty', 'receipt-mismatch'].includes(label);
    const id = await app.sessionManager.createSession({
      title: label, workspacePath: source, worktreeMode: 'worktree',
      ...(exclusive ? { exclusiveWorkspace: true } : {}),
    });
    const worktree = app.db.getSession(id)?.worktree;
    assert(worktree);
    const checkout = worktree.worktreePath;
    paths.set(label, checkout);
    const ref = { adapter: 'hyperneo', id };
    const todo = todos.addTodo(label, matter.id, {
      title: label, doneWhen: 'Done', instruction: null, named: null, check: null,
    }, now);
    sessions.create(todo.id, { verb: 'start', adapter: 'hyperneo' });
    sessions.recordRef(todo.id, ref);
    recordWorkerStarted(raw, ref, {
      startedBy: neo, todoId: todo.id, machine: hostname(), folder: source,
      checkout, harness: 'hyperneo',
    });
    const tracked = join(checkout, 'tracked.txt');
    const handle = exclusive ? openSync(tracked, 'r') : undefined;
    const archived = await app.sessionManager.archiveSessionResources(id, 'work_archive').finally(() => {
      if (handle !== undefined) closeSync(handle);
    });
    assert.equal(archived?.removed, false, JSON.stringify(archived));
    if (label !== 'receipt-mismatch') recordWorkArchived(raw, ref, 'Synthetic archive');
    if (label === 'dirty') writeFileSync(tracked, 'draft');
    if (label === 'archived-record') {
      assert.equal(app.db.getSession(id)?.metadata.archivedWorktree?.worktreePath, checkout);
      await app.db.updateSession(id, { worktree: undefined });
    }
    const other = { adapter: 'codex-desktop', id: crypto.randomUUID() };
    sessions.recordRef(todo.id, other);
    sessions.recordReleased(todo.id, {
      ok: true, value: { archived: true, worktree: { removed: true, directory: join(run, other.id) } },
    });
    if (label === 'receipt-mismatch') sessions.recordRef(todo.id, ref);
    todos.updateTodo(todo, { state: 'done', finishedAt: now }, now);
  }
  const path = (label: string) => {
    const checkout = paths.get(label);
    assert(checkout);
    return checkout;
  };
  const sweep = async (): Promise<Digest> => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, 'rpc.ts'), 'work.cleanup.sweep', '{}'], {
      cwd: run, env: { ...process.env, VERIFY_PORT: String(app.server.port) }, stdout: 'pipe', stderr: 'inherit',
    });
    const [body, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    assert.equal(exitCode, 0, body);
    return JSON.parse(body).reply;
  };
  const veto = 'unresolved_start:unavailable:preparing';
  const reserve = async (at: number, folder: string) => {
    const input = await sessions.inputs.accept(starting.id, neo, {
      verb: 'start', adapter: 'codex-desktop', place: { machine: hostname(), name: 'Synthetic', folder: source },
    }, 'Prepare', at);
    await app.db.gateway.run(retargetWorkDeliveryInput, { id: input, folder });
  };
  await reserve(now - 1, source);
  const unknown = await sweep();
  evidence.unknown = unknown;
  assert(unknown.kept[veto]?.includes(codexCheckout));
  assert(unknown.kept[veto]?.includes(path('clean')));
  const reuse = process.argv.includes('--reuse');
  const duringReuse = async () => {
    const place = { machine: hostname(), name: 'Synthetic', folder: source };
    const target = { verb: 'start' as const, adapter: 'codex-desktop', place };
    const input = await sessions.inputs.accept(starting.id, neo, target, 'Reuse', now);
    const ref = { adapter: target.adapter, id: crypto.randomUUID() };
    const work = {
      ref, place, status: 'done', title: 'Idle', lastActivityAt: now,
      execution: { machine: hostname(), directory: path('clean') },
    };
    let observed: Digest | undefined;
    const compacted = !process.argv.includes('--reject-compaction');
    let sent = false;
    const adapter = {
      id: ref.adapter, find: async () => [{ work: [work] }],
      status: async () => ({ ok: true, value: work }),
      compact: async () => {
        observed = await sweep();
        return { ok: true, value: { compacted } };
      },
      send: async () => {
        sent = true;
        return { ok: false, reason: 'not_open', notSent: true };
      },
    };
    const result = await reuseIdleWorker(
      { local: async () => { throw new Error('unexpected start'); } }, { ...target, message: 'Reuse', todoId: starting.id },
      neo, { role: 'neo', source: 'internal' }, {
        daemonName: hostname(), adapters: () => [adapter], freeWorkers: () => new Set([ref.id]),
        reusePolicy: async () => ({ mode: 'per_ask', sameMatter: [ref.id] }),
        claimWorker: async () => true,
        reserveCheckout: (id: string, folder: string) =>
          app.db.gateway.run(retargetWorkDeliveryInput, { id, folder }),
        workInputs: { retarget: (id: string, ref: null | typeof work.ref) =>
          app.db.gateway.run(retargetWorkDeliveryInput, { id, ref }) },
      } as unknown as WorkVerbDeps, input
    );
    assert.equal(result, null);
    assert.equal(sent, compacted);
    assert(observed);
    evidence.duringReuse = observed;
    assert.equal(observed.removed.length, 2, 'reuse blocked unrelated checkouts');
    const fallback = await sweep();
    evidence.fallback = fallback;
    assert(fallback.kept[veto]?.includes(path('dirty')), 'fallback retained stale scope');
    return observed;
  };
  if (!reuse) await reserve(now, path('clean'));
  const occupant = Bun.spawn(['/bin/cat'], { cwd: path('occupied'), stdin: 'pipe', stdout: 'ignore' });
  let digest: Digest;
  try {
    assert(await folderInUse(path('occupied')));
    digest = reuse ? await duringReuse() : await sweep();
  } finally {
    occupant.stdin.end();
    assert.equal(await occupant.exited, 0);
  }
  evidence.digest = digest;
  evidence.exists = Object.fromEntries([...paths].map(([label, checkout]) => [label, existsSync(checkout)]));
  const reason = (label: string) =>
    Object.entries(digest.kept).find(([, kept]) => kept.includes(path(label)))?.[0];
  assert.equal(evidence.old, 'archived');
  assert.equal(reason('clean'), 'unresolved_start:overlap:preparing');
  assert(existsSync(path('clean')));
  assert.equal(reason('legacy'), 'Exclusive ownership could not be established; kept.');
  assert.equal(reason('archived-record'), 'Exclusive ownership could not be established; kept.');
  assert.equal(reason('dirty'), 'The worktree has uncommitted changes; kept.');
  assert.equal(reason('occupied'), 'in_use');
  assert(
    !existsSync(codexCheckout),
    `Replacement checkout remained: ${reason('desktop-receipt-mismatch') ?? 'omitted from the sweep digest'}`
  );
  assert.deepEqual(
    digest.removed.map(({ directory }) => directory).sort(),
    [path('receipt-mismatch'), codexCheckout].sort()
  );
  assert(!existsSync(path('receipt-mismatch')));
  for (const label of ['legacy', 'archived-record', 'dirty', 'occupied']) assert(existsSync(path(label)));
  assert.equal(readFileSync(join(path('dirty'), 'tracked.txt'), 'utf8'), 'draft');
  assert.equal(readFileSync(join(source, 'tracked.txt'), 'utf8'), 'published');
  for (const action of ['INSERT', 'UPDATE'])
    raw.exec(`CREATE TRIGGER reject_retry_${action} BEFORE ${action} ON job_queue
      WHEN NEW.queue = 'work.cleanup.sweep' BEGIN SELECT RAISE(ABORT, 'Synthetic retry failure'); END`);
  sessions.bind(starting.id, current, Date.now());
  await app.internalEventBus.publish('neo.changed', {});
  raw.exec('DROP TRIGGER reject_retry_INSERT; DROP TRIGGER reject_retry_UPDATE;');
  await app.internalEventBus.publish('neo.changed', {});
  const retries = app.jobQueue.listJobs({ queue: 'work.cleanup.sweep', status: 'pending', limit: 10 });
  assert.equal(retries.filter(job => job.runAt <= Date.now()).length, 1);
  const retry = await sweep();
  evidence.retry = retry;
  assert(retry.removed.some(item => item.directory === path('clean')));
  assert(!existsSync(path('clean')));
  assert(existsSync(path('dirty')));
  console.log('PASS: old worker archived, 2 unrelated checkouts removed, 1 deferred checkout reclaimed after binding, RPC exit 0');
} finally {
  await app.cleanup();
  writeFileSync(join(run, 'evidence/observed.json'), JSON.stringify(evidence, null, 2));
}
