import { workerWorkEnvironment } from '../../../packages/daemon/src/lib/work-locations.ts';
import { NeoTodoSessionRepository } from '../../../packages/daemon/src/storage/repositories/neo-todo-session-repository.ts';
import { workerOpeningMessage } from '../../../packages/daemon/src/lib/drivers/start-folder.ts';
import { Database } from '../../../packages/daemon/src/storage/sqlite-compat.ts';
import { NeoAskTodoRepository } from '../../../packages/daemon/src/storage/repositories/neo-ask-todo-repository.ts';
import { hostname } from 'node:os';
import { chmodSync, closeSync, openSync } from 'node:fs';
import { workStartedSessionWrites } from '../../../packages/daemon/src/storage/repositories/work-started-sessions-worker.ts';
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';

const run = resolve(process.argv.at(-1)!);
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data'));
mkdirSync(join(run, 'evidence'), { recursive: true });
const evidence: Record<string, unknown> = {};

const config = () => getConfig({ port: 0, host: '127.0.0.1', dbPath: join(run, 'data/daemon.db') });
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined;
let ws: WebSocket | undefined;
async function rpc(method: string, data: unknown) {
  ws = createLocalSocket(`ws://127.0.0.1:${app!.server.port}/ws`);
  await new Promise<void>((done, fail) => {
    ws!.onopen = () => done();
    ws!.onerror = () => fail(new Error('connection failed'));
  });
  const reply = await new Promise<Record<string, unknown>>((done, fail) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => fail(new Error(`${method} timed out`)), 30000);
    ws!.onmessage = (event) => {
      const response = JSON.parse(String(event.data));
      if (response.id !== id && response.requestId !== id) return;
      clearTimeout(timer);
      done(response);
    };
    ws!.send(JSON.stringify({ id, type: 'REQ', sessionId: 'global', method, data, timestamp: new Date().toISOString(), version: '1.0.0' }));
  });
  ws.close();
  ws = undefined;
  return reply;
}

try {
  app = await createDaemonApp({ config: config(), verbose: false });
  await app.jobProcessor.stop();
  assert.notEqual(app.server.port, 8399);
  const raw = app.db.getDatabase();
  const todos = new NeoAskTodoRepository(raw);
  const ask = todos.openMatter({ id: 'outputs', sessionId: `neo:${crypto.randomUUID()}`, projectId: null, originMessageId: null,
    title: 'Outputs', request: 'Outputs', createdAt: Date.now() });
  const sweep = async () => {
    const reply = await rpc('operation.invoke', { name: 'work.cleanup.sweep', input: {} });
    assert(!reply.error, JSON.stringify(reply));
    return reply;
  };
  const gateway = app.db.gateway;
  const codex = join(run, 'home/.codex');
  mkdirSync(codex, { recursive: true });
  const state = new Database(join(codex, 'state_5.sqlite'));
  state.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, updated_at_ms INTEGER);
    CREATE TABLE project_roots (project_id TEXT, position INTEGER, path TEXT);
    CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT, first_user_message TEXT,
      cwd TEXT, source TEXT, archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT)`);
  const rollout = join(run, 'synthetic.jsonl');
  writeFileSync(rollout, '');
  const shared = join(run, 'shared');
  mkdirSync(shared);
  const startJob = async (id: string) => {
    const task = todos.addTodo(id, ask.id, { title: id, doneWhen: 'Done', instruction: null, named: null, check: null }, Date.now());
    const opening = await workerOpeningMessage({
      todoId: task.id, title: id, message: id, place: { machine: hostname(), folder: shared, name: 'Shared' },
    }, shared);
    const paths = [/^- Build output: (.+) \(HYPERNEO_BUILDS\)$/m, /^- Scratch: (.+)$/m].map(pattern => {
      const path = opening.match(pattern)?.[1];
      assert(path && existsSync(path));
      writeFileSync(join(path, 'file.o'), id);
      return path;
    });
    const ref = { adapter: 'codex-desktop', id };
    await gateway.call(workStartedSessionWrites, 'recordStarted', ref, shared, {
      startedBy: 'fixture', machine: hostname(), folder: shared, harness: ref.adapter, todoId: id,
    });
    return { task, paths, ref };
  };
  const active = await startJob('peer');
  const interrupted = await startJob('interrupted');
  todos.updateTodo(interrupted.task, { state: 'done', finishedAt: Date.now() }, Date.now());
  state.prepare("INSERT INTO threads VALUES ('interrupted','','','',?,'vscode',1,3,?)").run(shared, rollout);
  const stamp = () => raw.prepare("SELECT archived_at FROM work_started_sessions WHERE id = 'interrupted'").get().archived_at;
  await sweep();
  assert.equal(stamp(), null);
  raw.prepare("UPDATE work_started_sessions SET released_at = ?, claimed_by = 'peer' WHERE id = 'interrupted'").run(Date.now());
  await sweep();
  assert.equal(stamp(), null);
  raw.exec("UPDATE work_started_sessions SET claimed_by = NULL WHERE id = 'interrupted'");
  new NeoTodoSessionRepository(raw).create(active.task.id, { verb: 'start', adapter: 'codex-desktop' });
  raw.prepare("UPDATE neo_todo_sessions SET ref = ? WHERE todo_id = 'peer'").run(JSON.stringify(interrupted.ref));
  await sweep();
  assert.equal(stamp(), null);
  raw.prepare("UPDATE neo_todo_sessions SET ref = ? WHERE todo_id = 'peer'").run(JSON.stringify(active.ref));
  state.exec("UPDATE threads SET archived = 0 WHERE id = 'interrupted'");
  await sweep();
  assert.equal(stamp(), null);
  state.exec("UPDATE threads SET archived = 1 WHERE id = 'interrupted'");
  evidence.first = await sweep();
  assert(stamp(), 'fenced archived worker still has no stamp');
  assert(!interrupted.paths.some(existsSync));
  evidence.recovered = { removed: 2, liveClaimKept: true, unfencedKept: true };

  const native = await startJob('native-build');
  const [nativeBuilds] = native.paths;
  const env = workerWorkEnvironment(shared, native.task.id);
  assert.equal(env.GOCACHE, join(nativeBuilds, 'go-build'));
  assert.equal(env.GOMODCACHE, join(nativeBuilds, 'go-mod'));
  assert.equal(env.npm_config_cache, join(nativeBuilds, 'npm'));
  assert.equal(env.pnpm_config_store_dir, join(nativeBuilds, 'pnpm-store'));
  const generated = [
    `go-build/ab/${'ab'.repeat(32)}-a`,
    'go-mod/cache/download/example.org/lib/@v/v1.2.3.mod',
    `npm/_cacache/index-v5/ab/cd/${'0'.repeat(60)}`,
    `pnpm-store/v10/files/ab/${'0'.repeat(126)}-exec`,
    `checkout/cache/ab/${'ab'.repeat(32)}-d`,
    'checkout/mod/cache/download/example.org/lib/@v/v1.2.3.zip',
    `checkout/npm/_cacache/content-v2/sha512/ab/cd/${'0'.repeat(124)}`,
    `checkout/pnpm-store/v11/files/ab/${'0'.repeat(126)}`,
  ];
  const protectedFiles = [
    'checkout/cache/ab/proof.txt',
    'checkout/mod/cache/download/example.org/lib/@v/proof.zip',
    'checkout/npm/_cacache/content-v2/sha512/ab/cd/report.md',
    'checkout/pnpm-store/v11/files/ab/result.json',
    `checkout/cache/ff/${'ab'.repeat(32)}-d`,
  ];
  const populate = (root: string, names: string[]) => {
    for (const name of names) {
      const path = join(root, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, name);
    }
  };
  populate(nativeBuilds, [...generated, ...protectedFiles]);
  populate(active.paths[0], generated);
  const moduleTree = (cache: string) => {
    const dir = join(nativeBuilds, cache, 'example.org/lib@v1.2.3');
    const hash = join(nativeBuilds, cache, 'cache/download/example.org/lib/@v/v1.2.3.ziphash');
    mkdirSync(dirname(hash), { recursive: true });
    writeFileSync(hash, 'h1:zwA3vBAgD8Gh/cVLMsx71v/RY23YQ9Wdl8Lg1k4ZSH8=');
    mkdirSync(join(dir, 'sub'), { recursive: true });
    writeFileSync(join(dir, 'go.mod'), 'module example.org/lib\n');
    writeFileSync(join(dir, 'sub/lib.go'), 'package sub\n');
    return dir;
  };
  const clean = moduleTree('go-mod');
  const changed = moduleTree('checkout/mod');
  writeFileSync(join(changed, 'proof.txt'), 'keep');
  chmodSync(join(clean, 'sub'), 0o555);
  chmodSync(clean, 0o555);
  todos.updateTodo(native.task, { state: 'done', finishedAt: Date.now() }, Date.now());
  await gateway.call(workStartedSessionWrites, 'recordArchived', native.ref, 'fixture');
  const nativeFd = openSync(join(nativeBuilds, generated[0]), 'r');
  try {
    await sweep();
    assert(generated.every(name => existsSync(join(nativeBuilds, name))));
  } finally {
    closeSync(nativeFd);
  }
  try {
    evidence.sweep = await sweep();
    assert(!existsSync(clean), 'read-only extracted module was retained');
    assert.equal(readFileSync(join(changed, 'proof.txt'), 'utf8'), 'keep');
    assert.equal(readFileSync(join(changed, 'sub/lib.go'), 'utf8'), 'package sub\n');
    evidence.modules = { removed: 1, changedKept: 1 };
  } finally {
    for (const dir of [clean, join(clean, 'sub')]) if (existsSync(dir)) chmodSync(dir, 0o755);
  }
  for (const name of generated) {
    assert(!existsSync(join(nativeBuilds, name)), name);
    assert.equal(readFileSync(join(active.paths[0], name), 'utf8'), name);
  }
  for (const name of protectedFiles) assert.equal(readFileSync(join(nativeBuilds, name), 'utf8'), name);
  evidence.cache = { removed: generated.length, protected: protectedFiles.length, live: generated.length };
  state.close();
} finally {
  ws?.close();
  await app?.cleanup();
  writeFileSync(join(run, 'evidence/fenced-output.json'), JSON.stringify(evidence, null, 2));
}
process.exit(0);
